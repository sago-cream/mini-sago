import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ServerWebSocket } from "bun";
import {
  CHATBOT_PROTOCOL_VERSION,
  type ChatbotJob,
} from "../../contracts/worker-contract";
import { macAgentBridge, type MacAgentSocketData } from "./bridge";
import { DeveloperThreadStore } from "./developer-thread-store";
import type { DiscordRequest } from "./chatbot-context";

test("stdio proxy keeps chat continuations in the original Discord scope and revokes ended tasks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "developer-tools-"));
  const old = { ...process.env };
  const guild = "1282936453134815275",
    channel = "1290252977621176361",
    owner = "917446775873343600";
  process.env.MINISAGO_DEVELOPER_THREADS_PATH = join(directory, "tasks.sqlite");
  process.env.MINISAGO_GUILD_MEMORY_DIRECTORY = join(directory, "memory");
  process.env.MINISAGO_CHATBOT_OWNER_USER_ID = owner;
  process.env.MINISAGO_T3_URL = "https://t3.example/mcp";
  const secret = "developer-tools-test-secret-at-least-32-bytes";
  process.env.MINISAGO_WORKER_BRIDGE_SECRET = secret;
  process.env.MINISAGO_FEATURE_AVAILABILITY_FILE = join(
    directory,
    "features.json",
  );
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
  const sourceId = "1579507682304335884";
  let sourceChannel = channel;
  const jobs: ChatbotJob[] = [];
  let notifyDispatch!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    notifyDispatch = resolve;
  });
  const worker = {
    data: { authenticated: false },
    send: (value: string) => {
      const payload = JSON.parse(value);
      if (payload.type === "job") {
        jobs.push(payload.job);
        notifyDispatch();
      }
    },
    close: () => undefined,
  } as unknown as ServerWebSocket<MacAgentSocketData>;
  const discord = (async (path: string, options?: any) => {
    if (path === "/users/@me") return { id: "123456789012345678" };
    if (path.includes("/members/")) return { user: { id: owner }, roles: [] };
    if (path.endsWith("/messages") && options?.method === "POST") {
      sent.push(path);
      return { id: "1290252977621176400" };
    }
    if (path.endsWith(`/messages/${sourceId}`))
      return {
        id: sourceId,
        channel_id: sourceChannel,
        guild_id: guild,
        author: { id: "123456789012345679" },
        timestamp: new Date().toISOString(),
        attachments: [
          {
            id: "123456789012345688",
            filename: "correct.jpg",
            content_type: "image/jpeg",
            size: 100,
            url: "https://cdn.discordapp.com/attachments/test/correct.jpg",
          },
        ],
      };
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
    expect(text).toContain("continue_in_chat");
    expect(text).toContain("get_chat_continuation");

    expect(text).not.toContain("Bearer");
    const result = await call({
      action: "call",
      name: "send_channel_message",
      arguments: { content: "test" },
    });
    expect(JSON.stringify(result)).toContain("complete");
    expect(sent).toEqual([`/channels/${channel}/messages`]);
    macAgentBridge.open(worker);
    macAgentBridge.message(
      worker,
      JSON.stringify({
        type: "authenticate",
        protocolVersion: CHATBOT_PROTOCOL_VERSION,
        secret,
        workerId: "oracle",
        repositories: [],
      }),
    );
    macAgentBridge.message(
      worker,
      JSON.stringify({
        type: "availability",
        available: true,
        capacity: 1,
      }),
    );
    const continuation = {
      action: "call",
      name: "continue_in_chat",
      arguments: {
        task: "Convert the correct JPG and replace WHAT",
        sourceMessageId: sourceId,
      },
    };
    sourceChannel = "other-channel";
    expect(JSON.stringify(await call(continuation))).toContain(
      "Source message is not in the origin channel",
    );
    expect(jobs).toHaveLength(0);
    sourceChannel = channel;
    const started = await call(continuation);
    const decode = (result: Awaited<ReturnType<typeof call>>) => {
      const outer = JSON.parse(
        (result.content as Array<{ text: string }>)[0]!.text,
      );
      return outer.structuredContent as {
        id: string;
        status: string;
        reply?: string;
      };
    };
    const accepted = decode(started);
    expect(accepted.status).toBe("accepted");
    const statusCall = {
      action: "call",
      name: "get_chat_continuation",
      arguments: { id: accepted.id },
    };
    await dispatched;
    expect(decode(await call(statusCall))).toEqual(accepted);
    expect(decode(await call(continuation))).toEqual(accepted);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      purpose: "answer",
      executionRoute: "chat",
      requesterUserId: owner,
      channelId: channel,
      request: continuation.arguments.task,
      requestMessage: {
        id: "1579507682304335883",
        referencedMessage: {
          id: sourceId,
          attachments: [{ filename: "correct.jpg" }],
        },
      },
    });
    const job = jobs[0]!;
    if (job.purpose !== "answer")
      throw new Error("Expected a normal answer job");
    const { handleChatbotMcpRequest, handleChatbotMediaRequest } =
      await import("./mcp");
    const headers = { Authorization: `Bearer ${job.mcpAccessToken}` };
    const tools = await handleChatbotMcpRequest(
      new Request("http://localhost/api/chatbot/mcp", {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    const workerTools = await tools.text();
    expect(workerTools).toContain("add_guild_expression");
    expect(workerTools).toContain("delete_guild_sticker");
    expect(workerTools).not.toContain("continue_in_chat");
    // A worker can publish a transformed image to the same request registry.
    // The registered Discord tools consume it with the same session token.
    const url = "http://localhost/api/chatbot/media/converted.png";
    const uploaded = await handleChatbotMediaRequest(
      new Request(url, {
        method: "POST",
        headers: { ...headers, "content-type": "image/png" },
        body: new Uint8Array([1, 2, 3]),
      }),
    );
    expect(uploaded.ok).toBe(true);
    const read = await handleChatbotMediaRequest(new Request(url, { headers }));
    expect(new Uint8Array(await read.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    macAgentBridge.message(
      worker,
      JSON.stringify({
        type: "result",
        jobId: job.id,
        ok: true,
        content: JSON.stringify({ reply: "Sticker replaced", reaction: null }),
      }),
    );
    let status = decode(await call(statusCall));
    for (let i = 0; i < 20 && status.status === "accepted"; i++) {
      await Bun.sleep(10);
      status = decode(await call(statusCall));
    }
    expect(status).toMatchObject({
      status: "delivered",
      reply: "Sticker replaced",
    });
    expect(
      (await handleChatbotMediaRequest(new Request(url, { headers }))).status,
    ).toBe(401);
    expect(decode(await call(continuation))).toEqual(status);
    expect(jobs).toHaveLength(1);
    expect(sent).toEqual([
      `/channels/${channel}/messages`,
      `/channels/${channel}/messages`,
    ]);
    guildOverride = "other-guild";
    expect((await call({ action: "list" })).isError).toBe(true);
    guildOverride = undefined;
    process.env.MINISAGO_CHATBOT_OWNER_USER_ID = "917446775873343601";
    expect((await call({ action: "list" })).isError).toBe(true);
    process.env.MINISAGO_CHATBOT_OWNER_USER_ID = owner;
    store.remove("1290252977621176399");
    expect((await call({ action: "list" })).isError).toBe(true);
    expect((await call(statusCall)).isError).toBe(true);
    expect((await call({ action: "list", threadId: "unknown" })).isError).toBe(
      true,
    );
  } finally {
    macAgentBridge.close(worker);
    await client.close();
    server.stop(true);
    store.close();
    for (const key of Object.keys(process.env))
      if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
    await rm(directory, { recursive: true, force: true });
  }
});
