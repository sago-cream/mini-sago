import {
  discordContextFixtures,
  forwardedFilesFixture,
  contextFiles,
} from "../../contracts/test-fixtures/discord-context";
import { expect, spyOn, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { macAgentBridge, type MacAgentSocketData } from "./bridge";
import { CHATBOT_PROTOCOL_VERSION } from "../../contracts/worker-contract";
import { createDeveloperThread, DeveloperTaskRegistry } from "./t3-coding";
import { DeveloperThreadStore } from "./developer-thread-store";
import { handleChatbotMention, withDeveloperMcpSession } from "./chatbot";
import type { T3Connection, T3ThreadRead } from "./t3-client";
import {
  toChatbotMessage,
  type DiscordMessage,
  type DiscordRequest,
} from "./chatbot-context";
import type { OracleAnswerJob } from "../../contracts/worker-contract";

const access = {
  ownerUserId: "owner",
  guildIds: new Set<string>(),
  channelIds: new Set<string>(),
  roleIds: new Set<string>(),
};
const message = (
  content: string,
  id = "message",
  author = "owner",
): DiscordMessage => ({
  id,
  channel_id: "discord-thread",
  guild_id: "guild",
  author: { id: author },
  content,
  timestamp: new Date().toISOString(),
});
const job: OracleAnswerJob = {
  id: "job",
  requesterUserId: "owner",
  purpose: "answer",
  executionRoute: "oracle",
  repository: "owner/repo",
  channelId: "discord-thread",
  requestMessageId: "message",
  request: "Fix the bug",
  messages: [],
  mcpAccessToken: "must-not-reach-t3",
};
function fixture(
  relayTimers?: ConstructorParameters<typeof DeveloperTaskRegistry>[3],
) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const posts: Array<{ path: string; method?: string; body: any }> = [];
  let items: T3ThreadRead["items"] = [];
  let status = "idle";
  let link: string | null | undefined = "https://t3.example/thread/t3-thread";
  let failSend = false;
  let failStop = false;
  let launches = 0;
  const store = new DeveloperThreadStore(":memory:");
  const client: T3Connection = {
    url: "https://t3.example/mcp",
    async call(name, args) {
      calls.push({ name, args });
      if (name === "t3_project_list")
        return {
          projects: [
            {
              id: "project",
              repositoryIdentity: {
                locator: { remoteUrl: "git@github.com:owner/repo.git" },
              },
            },
          ],
          nextCursor: null,
        };
      if (name === "t3_thread_launch") {
        launches++;
        return {
          threadId: launches === 1 ? "t3-thread" : `t3-thread-${launches}`,
          projectId: "project",
          link,
        };
      }
      if (name === "t3_thread_send" || name === "t3_thread_send_attachments") {
        if (failSend) throw new Error("network failure");
        return { threadId: "t3-thread", runId: "run", delivery: "started" };
      }
      if (name === "t3_thread_interrupt") {
        if (failStop) throw new Error("offline");
        return {};
      }
      if (name === "t3_thread_read")
        return {
          thread: {
            threadId: args.threadId,
            projectId: "project",
            title: "Fix",
            link,
            status,
            model: "project-model",
            runtimeMode: "full-access",
            pendingRequestCount: 0,
            branch: "fix/bug",
            archived: false,
          },
          items: items.filter(
            (item) => item.position > Number(args.afterPosition ?? -1),
          ),
          hasMore: false,
          nextPosition: items.at(-1)?.position ?? null,
        };
      throw new Error(`Unexpected tool ${name}`);
    },
  };
  const discord = (async (path, init) => {
    posts.push({ path, method: init?.method, body: init?.body });
    return { type: 11, id: `discord-${posts.length}` };
  }) as DiscordRequest;
  const registry = new DeveloperTaskRegistry(
    client,
    store,
    undefined,
    relayTimers,
  );
  return {
    calls,
    posts,
    store,
    client,
    discord,
    registry,
    setItems(next: typeof items) {
      items = next;
    },
    setStatus(next: string) {
      status = next;
    },
    setLink(next: typeof link) {
      link = next;
    },
    failSend() {
      failSend = true;
    },
    failStop() {
      failStop = true;
    },
    start: () =>
      registry.start({
        message: message(job.request),
        job,
        title: "Fix bug",
        discordRequest: discord,
      }),
    handle: (content: string, id = content) =>
      registry.handle(message(content, id), "bot", access, discord),
  };
}
test.each([
  { type: 11, parentType: 0 },
  { type: 12, parentType: 0 },
  { type: 10, parentType: 5 },
  { type: 11, parentType: 15 },
  { type: 11, parentType: 16 },
])(
  "creates separate coding conversations under the parent: %o",
  async ({ type, parentType }) => {
    const calls: Array<{ path: string; init: any }> = [];
    const discord = (async (path, init) => {
      calls.push({ path, init });
      if (path === "/channels/discord-thread")
        return { type, parent_id: "parent" };
      if (path === "/channels/parent") return { type: parentType };
      return { id: "sibling" };
    }) as DiscordRequest;
    expect(
      await createDeveloperThread(
        message("New task"),
        "Update Next.js",
        discord,
        true,
      ),
    ).toBe("sibling");
    expect(calls[2]).toEqual({
      path: "/channels/parent/threads",
      init: {
        method: "POST",
        body: {
          name: "Update Next.js",
          auto_archive_duration: 4320,
          ...([15, 16].includes(parentType)
            ? {
                message: {
                  content:
                    "Coding request: https://discord.com/channels/guild/discord-thread/message",
                  allowed_mentions: { parse: [] },
                },
              }
            : { type }),
        },
      },
    });
    if (type === 12)
      expect(calls[3]).toEqual({
        path: "/channels/sibling/thread-members/owner",
        init: { method: "PUT" },
      });
    else expect(calls).toHaveLength(3);
  },
);

test("fails before creating a sibling if the current thread has no parent", async () => {
  const paths: string[] = [];
  const discord = (async (path) => {
    paths.push(path);
    return { type: 11 };
  }) as DiscordRequest;
  await expect(
    createDeveloperThread(message("New task"), "Update Next.js", discord, true),
  ).rejects.toThrow("no parent");
  expect(paths).toEqual(["/channels/discord-thread"]);
});

function item(
  position: number,
  text: string,
  status = "completed",
  type = "assistant_message",
) {
  return {
    position,
    itemId: `item-${position}`,
    sourceThreadId: "t3-thread",
    visibility: "local",
    type,
    status,
    text,
    textTruncated: false,
    runId: "run",
  };
}

test("concurrent project discovery shares a lookup with coding startup", async () => {
  const f = fixture();
  try {
    const repositories = await Promise.all([
      f.registry.availableRepositories(),
      f.registry.availableRepositories(),
    ]);
    expect(repositories).toEqual([["owner/repo"], ["owner/repo"]]);
    await f.start();
    expect(
      f.calls.filter((call) => call.name === "t3_project_list"),
    ).toHaveLength(1);
  } finally {
    f.store.close();
  }
});

test("failed project discovery can be retried when starting a task", async () => {
  const f = fixture();
  const call = f.client.call.bind(f.client);
  let fail = true;
  f.client.call = async (name, args) => {
    if (name === "t3_project_list" && fail) throw new Error("offline");
    return call(name, args);
  };
  try {
    expect(await f.registry.availableRepositories()).toEqual([]);
    fail = false;
    await f.start();
    expect(f.calls.some((call) => call.name === "t3_thread_send")).toBe(true);
  } finally {
    f.store.close();
  }
});

test("coding startup refreshes expired project metadata before launching", async () => {
  const f = fixture();
  await f.registry.availableRepositories();
  const now = spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
  const call = f.client.call.bind(f.client);
  f.client.call = async (name, args) =>
    name === "t3_project_list"
      ? { projects: [], nextCursor: null }
      : call(name, args);
  try {
    await expect(f.start()).rejects.toThrow("Register one active T3 project");
    expect(f.calls.some((call) => call.name === "t3_thread_launch")).toBe(
      false,
    );
  } finally {
    now.mockRestore();
    f.store.close();
  }
});

test("starts an ordinary T3 worktree with project defaults and sends the owner's unwrapped request", async () => {
  const f = fixture();
  await f.start();
  const launch = f.calls.find((call) => call.name === "t3_thread_launch")!.args;
  expect(launch).toEqual({
    projectId: "project",
    title: "Fix bug",
    workspaceStrategy: {
      type: "worktree",
      baseRef: "HEAD",
      startFromOrigin: true,
    },
    clientRequestId: "discord-thread:discord-thread",
  });
  const send = f.calls.find((call) => call.name === "t3_thread_send")!.args;
  expect(send.message).toStartWith("Fix the bug\n");
  expect(send.message).toContain(
    "https://discord.com/channels/guild/discord-thread",
  );
  expect(send.mode).toBe("auto");
  expect(JSON.stringify(f.calls)).not.toContain("must-not-reach-t3");
  expect(
    f.posts.some((post) => post.body?.content?.includes("[Open in T3]")),
  ).toBe(true);
  expect(f.store.get("discord-thread")!.t3!.threadId).toBe("t3-thread");
  f.store.close();
});

test.each([null, undefined])(
  "starts and continues coding when T3 has no session link: %s",
  async (link) => {
    const f = fixture();
    f.setLink(link);
    try {
      await f.start();
      expect(f.store.get("discord-thread")!.t3!.link).toBeUndefined();
      expect(
        f.posts.some((post) => post.body?.content?.includes("T3 session")),
      ).toBe(true);
      f.setItems([item(1, "Fixed the bug.")]);
      await f.handle("Continue with tests", "continuation");
      expect(
        f.calls.filter((call) => call.name === "t3_thread_send"),
      ).toHaveLength(2);
      expect(
        f.posts.some((post) => post.body?.content === "Fixed the bug."),
      ).toBe(true);
    } finally {
      f.store.close();
    }
  },
);

test("keeps an existing session link when a later T3 read returns null", async () => {
  const f = fixture();
  try {
    await f.start();
    f.setLink(null);
    f.setItems([item(1, "Tests passed.")]);
    await f.registry.sync(f.store.get("discord-thread")!, f.discord);
    expect(f.store.get("discord-thread")!.t3!.link).toBe(
      "https://t3.example/thread/t3-thread",
    );
    expect(f.posts.some((post) => post.body?.content === "Tests passed.")).toBe(
      true,
    );
  } finally {
    f.store.close();
  }
});

test.each([false, true])(
  "preserves the actual origin across separate-thread creation and registry restart (sibling: %s)",
  async (sibling) => {
    const f = fixture();
    try {
      const origin = {
        ...message("Fix context and announce here", "1579507682304335883"),
        guild_id: "1282936453134815275",
        channel_id: "1290252977621176361",
      };
      const discord = (async (path, init) => {
        if (path === `/channels/${origin.channel_id}`)
          return sibling ? { type: 11, parent_id: "parent" } : { type: 0 };
        if (path === "/channels/parent") return { type: 0 };
        if (path.endsWith("/threads")) return { id: "development-thread" };
        return f.discord(path, init);
      }) as DiscordRequest;
      await f.registry.start({
        message: origin,
        job: { ...job, request: origin.content! },
        newThread: sibling,
        discordRequest: discord,
      });
      const saved = f.store.get("development-thread")!;
      expect(saved.source).toEqual({
        guildId: origin.guild_id,
        channelId: origin.channel_id,
        messageId: origin.id,
      });
      const restarted = new DeveloperTaskRegistry(f.client, f.store);
      await restarted.handle(
        {
          ...origin,
          id: "followup",
          channel_id: "development-thread",
          content: "Deploy and announce in the original channel",
        },
        "bot",
        access,
        discord,
      );
      const sends = f.calls.filter((call) => call.name === "t3_thread_send");
      expect(sends).toHaveLength(2);
      for (const send of sends) {
        expect(send.args.message).toContain(
          `Origin: ${JSON.stringify({ ...saved.source, url: `https://discord.com/channels/${origin.guild_id}/${origin.channel_id}/${origin.id}` })}`,
        );
        expect(send.args.message).toContain(
          "Development conversation: https://discord.com/channels/1282936453134815275/development-thread",
        );
        expect(send.args.message).toContain("sh ~/.t3/maintenance status");
        expect(send.args.message).toContain(
          "Only when the owner explicitly requests an Oracle T3 Codex CLI upgrade",
        );
        expect(send.args.message).toContain('"here", "this channel"');
        expect(send.args.message).toContain(
          "A T3 reply or development-thread relay alone does not complete it",
        );
      }
      expect(sends[0]!.args.message).toContain("exact remaining task");
      expect(sends[1]!.args.message).not.toContain("exact remaining task");
      expect(sends[1]!.args.message).toContain("get_chat_continuation");
      expect(sends[1]!.args.message).toContain(
        "Current Discord message: https://discord.com/channels/1282936453134815275/development-thread/followup",
      );
    } finally {
      f.store.close();
    }
  },
);

test.each([true, false])(
  "legacy task origin is recovered only from saved source (source: %s)",
  async (hasSource) => {
    const f = fixture();
    try {
      await f.start();
      const saved = f.store.get("discord-thread")!;
      if (hasSource)
        saved.source = {
          channelId: "original-channel",
          messageId: "original-message",
        };
      else delete saved.source;
      f.store.save(saved);
      const restarted = new DeveloperTaskRegistry(f.client, f.store);
      await restarted.handle(
        message("Announce in the original channel", "followup"),
        "bot",
        access,
        f.discord,
      );
      const payload = f.calls
        .filter((call) => call.name === "t3_thread_send")
        .at(-1)!.args.message;
      expect(payload).toContain(
        hasSource
          ? 'Origin: {"guildId":"guild","channelId":"original-channel","messageId":"original-message"'
          : "Origin: unavailable for this legacy task",
      );
    } finally {
      f.store.close();
    }
  },
);

test("continuations and status work without a coding worker or rerouting, and duplicate Discord deliveries do not rerun", async () => {
  const f = fixture();
  await f.start();
  const reopened = new DeveloperTaskRegistry(f.client, f.store);
  await handleChatbotMention({
    message: message("Use a simpler implementation", "followup"),
    botUserId: "bot",
    accessConfig: access,
    discordRequest: f.discord,
    developerTaskRegistry: reopened,
  });
  await reopened.handle(
    message("Use a simpler implementation", "followup"),
    "bot",
    access,
    f.discord,
  );
  const sent = f.calls.filter((call) => call.name === "t3_thread_send");
  expect(sent).toHaveLength(2);
  expect(sent[1]!.args.message).toStartWith("Use a simpler implementation\n");
  await reopened.handle(
    message("status", "status-message"),
    "bot",
    access,
    f.discord,
  );
  expect(f.calls.filter((call) => call.name === "t3_thread_send")).toHaveLength(
    2,
  );
  f.store.close();
});

test.each(["member", "bot", "webhook", "wrong-guild", "changed-owner"])(
  "rejects unauthorized T3 control: %s",
  async (scenario) => {
    const f = fixture();
    await f.start();
    const before = f.calls.length;
    const input = message(
      "Merge and deploy",
      "untrusted",
      scenario === "member" ? "member" : "owner",
    );
    if (scenario === "bot") input.author!.bot = true;
    if (scenario === "webhook") input.webhook_id = "webhook";
    if (scenario === "wrong-guild") input.guild_id = "other";
    expect(
      await f.registry.handle(
        input,
        "bot",
        scenario === "changed-owner"
          ? { ...access, ownerUserId: "replacement" }
          : access,
        f.discord,
      ),
    ).toBe(false);
    expect(f.calls).toHaveLength(before);
    f.store.close();
  },
);

test("streams assistant updates by editing the same Discord message and relays T3 UI output after restart", async () => {
  const f = fixture();
  await f.start();
  f.setItems([item(0, "Inspecting", "running")]);
  await f.registry.sync(f.registry.saved("discord-thread")!, f.discord);
  const streamed = f.posts.at(-1)!;
  expect(streamed.method).toBe("POST");
  f.setItems([
    item(0, "Inspecting the project.", "completed"),
    item(1, "private reasoning", "completed", "reasoning"),
    item(2, "Fixed from the T3 UI."),
  ]);
  const reopened = new DeveloperTaskRegistry(f.client, f.store);
  await reopened.sync(reopened.saved("discord-thread")!, f.discord);
  expect(
    f.posts.some(
      (post) =>
        post.method === "PATCH" &&
        post.body?.content === "Inspecting the project.",
    ),
  ).toBe(true);
  expect(
    f.posts.some((post) => post.body?.content === "private reasoning"),
  ).toBe(false);
  expect(
    f.posts.some((post) => post.body?.content === "Fixed from the T3 UI."),
  ).toBe(true);
  const count = f.posts.length;
  await reopened.sync(reopened.saved("discord-thread")!, f.discord);
  expect(f.posts).toHaveLength(count);
  expect(f.store.get("discord-thread")!.t3!.cursor).toBe(2);
  f.store.close();
});

test("preserves long replies rather than dropping text at Discord's message limit", async () => {
  const f = fixture();
  await f.start();
  f.setItems([item(0, "a".repeat(5000))]);
  await f.registry.sync(f.registry.saved("discord-thread")!, f.discord);
  const chunks = f.posts.filter((post) =>
    /^a+$/u.test(post.body?.content ?? ""),
  );
  expect(chunks.map((post) => post.body?.content).join("")).toHaveLength(5000);
  expect(
    chunks.every((post) => post.body.allowed_mentions.parse.length === 0),
  ).toBe(true);
  f.store.close();
});

test("stop and end use T3 Stop semantics and preserve the T3 session", async () => {
  const f = fixture();
  await f.start();
  await f.handle("stop");
  expect(
    f.calls.find((call) => call.name === "t3_thread_interrupt")!.args.stop,
  ).toBe(true);
  await f.registry.end("discord-thread", "guild", "owner", f.discord);
  expect(f.store.get("discord-thread")).toBeUndefined();
  expect(f.calls.some((call) => /delete|archive/u.test(call.name))).toBe(false);
  f.store.close();
});

test("keeps the association when T3 cannot confirm a stop", async () => {
  const f = fixture();
  await f.start();
  f.failStop();
  expect(
    (await f.registry.end("discord-thread", "guild", "owner", f.discord))
      .status,
  ).toBe("unavailable");
  expect(f.store.get("discord-thread")).toBeDefined();
  f.store.close();
});

test("does not replay an ambiguous send failure or start another session after a connection change", async () => {
  const f = fixture();
  await f.start();
  f.failSend();
  await f.handle("Do the change", "uncertain");
  await f.handle("Do the change", "uncertain");
  expect(f.calls.filter((call) => call.name === "t3_thread_send")).toHaveLength(
    2,
  );
  expect(
    f.posts.some((post) =>
      post.body?.content?.includes("could not be confirmed"),
    ),
  ).toBe(true);
  const other = new DeveloperTaskRegistry(
    { ...f.client, url: "https://another.example/mcp" },
    f.store,
  );
  await other.handle(message("continue", "next"), "bot", access, f.discord);
  expect(f.calls.filter((call) => call.name === "t3_thread_send")).toHaveLength(
    2,
  );
  f.store.close();
});

test.each([false, true])(
  "uploads Discord attachments through T3 (forward-only: %s)",
  async (forwarded) => {
    const f = fixture();
    await f.start();
    const uploadedBytes: number[][] = [];
    const transport: T3Connection = {
      url: f.client.url,
      async call(name, args) {
        if (name === "t3_attachment_prepare_upload") {
          f.calls.push({ name, args });
          return {
            attachmentId: `upload-${f.calls.filter((call) => call.name === "t3_attachment_prepare_upload").length}`,
            relativeUrl: "/api/attachments/upload/test",
          };
        }
        return f.client.call(name, args);
      },
    };
    const fetcher = (async (url, init) => {
      if (String(url).startsWith("https://cdn.discordapp.com/"))
        return new Response(new Uint8Array([1, 2, 3]), {
          headers: {
            "Content-Type": String(url).endsWith(".txt")
              ? "text/plain"
              : "image/png",
          },
        });
      uploadedBytes.push([...new Uint8Array(init!.body as Uint8Array)]);
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const registry = new DeveloperTaskRegistry(transport, f.store, fetcher);
    const input = message("Use this screenshot", "with-image");
    input.attachments = [
      {
        id: "image",
        filename: "screenshot.png",
        content_type: "image/png",
        size: 3,
        url: "https://cdn.discordapp.com/attachments/image.png",
      },
    ];
    await registry.handle(
      forwarded ? forwardedFilesFixture : input,
      "bot",
      access,
      f.discord,
    );
    expect(uploadedBytes).toEqual(
      forwarded
        ? [
            [1, 2, 3],
            [1, 2, 3],
          ]
        : [[1, 2, 3]],
    );
    const sent = f.calls.find(
      (call) => call.name === "t3_thread_send_attachments",
    )!;
    expect(sent.args.threadId).toBe("t3-thread");
    expect(sent.args.message).toContain(
      "Discord routing context (host-provided)",
    );
    if (forwarded) {
      expect(sent.args.message).toContain("[Forwarded message]");
      expect(sent.args.attachments).toMatchObject(
        contextFiles.map((file, index) => ({
          id: `upload-${index + 1}`,
          name: file.filename,
          sizeBytes: 3,
          mimeType: file.content_type,
          type: index === 0 ? "image" : "file",
        })),
      );
    } else {
      expect(sent.args).toMatchObject({
        message: expect.stringContaining("Use this screenshot\n"),
        attachments: [
          {
            id: "upload-1",
            name: "screenshot.png",
            type: "image",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      });
    }
    f.store.close();
  },
);

test.each([false, true])(
  "owner routing starts linked T3 work and releases the chat worker (separate task: %s)",
  async (separate) => {
    const { macAgentBridge } = await import("./bridge");
    const { CHATBOT_PROTOCOL_VERSION } =
      await import("../../contracts/worker-contract");
    const f = fixture();
    const oldSecret = process.env.MINISAGO_WORKER_BRIDGE_SECRET;
    const secret = "t3-routing-test-secret-at-least-32-bytes";
    process.env.MINISAGO_WORKER_BRIDGE_SECRET = secret;
    const sent: any[] = [];
    const socket = {
      data: { authenticated: false },
      send(raw: string) {
        sent.push(JSON.parse(raw));
      },
      close() {},
    } as any;
    try {
      if (separate) await f.start();
      const initialPostCount = f.posts.length;
      const original = f.store.get("discord-thread");
      macAgentBridge.open(socket);
      macAgentBridge.message(
        socket,
        JSON.stringify({
          type: "authenticate",
          protocolVersion: CHATBOT_PROTOCOL_VERSION,
          secret,
          workerId: "oracle",
          repositories: ["unrelated/worker-repo"],
        }),
      );
      macAgentBridge.message(
        socket,
        JSON.stringify({ type: "availability", available: true, capacity: 1 }),
      );
      const input = message(
        separate
          ? "open another thread to work on next.js version update"
          : "<@123456789012345678> Fix the bug",
        "initial-routing",
      );
      const discord = (async (path, init) => {
        if (path.includes("messages?")) {
          expect(f.calls.some((call) => call.name === "t3_project_list")).toBe(
            true,
          );
          return [];
        }
        if (path === "/channels/discord-thread")
          return { type: 11, parent_id: "parent" };
        if (path === "/channels/parent") return { type: 0 };
        if (path === "/channels/parent/threads") {
          f.posts.push({ path, method: init?.method, body: init?.body });
          return { id: "sibling" };
        }
        return f.discord(path, init);
      }) as DiscordRequest;
      let advertised: string[] = [];
      await handleChatbotMention({
        message: input,
        botUserId: "123456789012345678",
        accessConfig: access,
        discordRequest: discord,
        developerTaskRegistry: f.registry,
        executionOptions: {
          lazyPreviousTrace: true,
          routeRequest: async (routeJob) => {
            advertised = routeJob.availableRepositories;
            expect(routeJob.currentRepository).toBe(
              separate ? "owner/repo" : undefined,
            );
            return JSON.stringify({
              route: "oracle",
              repository: "owner/repo",
              threadTitle: "Fix bug",
            });
          },
        },
        guildMemoryStore: {
          ensure: async () => ({ revision: 0, entries: [] }),
          mutate: async () => {
            throw new Error("Unexpected memory write");
          },
        } as any,
      });
      if (separate) {
        expect(f.store.get("discord-thread")).toEqual(original);
        expect(f.store.get("sibling")?.t3?.threadId).toBe("t3-thread-2");
        await Promise.all(
          [0, 1].map(() =>
            f.registry.start({
              message: input,
              job,
              newThread: true,
              discordRequest: discord,
            }),
          ),
        );
        await f.registry.handle(
          {
            ...message("Continue the update", "sibling-follow-up"),
            channel_id: "sibling",
          },
          "bot",
          access,
          discord,
        );
        expect(
          f.calls.filter((call) => call.name === "t3_thread_send").at(-1)?.args
            .threadId,
        ).toBe("t3-thread-2");
        expect(f.store.get("sibling")?.repository).toBe("owner/repo");
        expect(
          f.calls.filter((call) => call.name === "t3_thread_launch"),
        ).toHaveLength(2);
        expect(
          f.calls.filter((call) => call.name === "t3_thread_send")[1]?.args
            .message,
        ).toContain("next.js version update");
        expect(
          f.calls.filter((call) => call.name === "t3_thread_send")[1]?.args
            .message,
        ).toContain("Do the requested repository work in this session.");
        expect(f.posts).toContainEqual({
          path: "/channels/parent/threads",
          method: "POST",
          body: { name: "Fix bug", auto_archive_duration: 4320, type: 11 },
        });
        expect(
          f.posts.some(
            (post) =>
              post.path === "/channels/sibling/messages" &&
              post.body?.content?.includes("Open in T3"),
          ),
        ).toBe(true);
        expect(
          f.posts
            .slice(initialPostCount)
            .some(
              (post) =>
                post.path === "/channels/discord-thread/messages" &&
                post.method === "POST",
            ),
        ).toBe(false);
        expect(
          f.posts.some((post) =>
            post.path.includes(
              "/channels/discord-thread/messages/initial-routing/threads",
            ),
          ),
        ).toBe(false);
      }
      expect(advertised).toEqual(["owner/repo"]);
      expect(
        f.calls.filter((call) => call.name === "t3_project_list"),
      ).toHaveLength(1);
      expect(f.calls.some((call) => call.name === "t3_thread_send")).toBe(true);
      expect(
        sent.some(
          (message) =>
            message.type === "job" && message.job.executionRoute === "oracle",
        ),
      ).toBe(false);
      const available = macAgentBridge.acquireWorkflow(["chat"]);
      expect(available.status).toBe("accepted");
      if (available.status === "accepted") available.workflow.release();
    } finally {
      macAgentBridge.close(socket);
      f.store.close();
      if (oldSecret === undefined)
        delete process.env.MINISAGO_WORKER_BRIDGE_SECRET;
      else process.env.MINISAGO_WORKER_BRIDGE_SECRET = oldSecret;
    }
  },
);

test("answers a single native task question through Discord without granting a tool approval", async () => {
  const f = fixture();
  await f.start();
  const client: T3Connection = {
    ...f.client,
    async call(name, args) {
      if (name === "t3_pending_request") {
        f.calls.push({ name, args });
        if (args.action === "list") return { requestIds: ["question-request"] };
        if (args.action === "read")
          return {
            requestId: "question-request",
            questions: [
              {
                id: "approach",
                question: "Which approach?",
                options: [{ label: "Simple" }],
              },
            ],
          };
        return {};
      }
      return f.client.call(name, args);
    },
  };
  const registry = new DeveloperTaskRegistry(client, f.store);
  f.setItems([
    item(0, "working command", "running", "command_execution"),
    item(1, "question", "pending", "user_input_request"),
  ]);
  await registry.sync(registry.saved("discord-thread")!, f.discord);
  expect(
    f.posts.some((post) =>
      JSON.stringify(post.body?.components ?? []).includes("Which approach?"),
    ),
  ).toBe(true);
  await registry.handle(message("Simple", "answer"), "bot", access, f.discord);
  const answer = f.calls.find(
    (call) =>
      call.name === "t3_pending_request" && call.args.action === "respond",
  )!;
  expect(answer.args).toMatchObject({
    requestId: "question-request",
    answers: { approach: expect.stringContaining("Simple\n") },
  });
  expect(f.calls.filter((call) => call.name === "t3_thread_send")).toHaveLength(
    1,
  );
  expect(f.calls.some((call) => call.name.includes("approval"))).toBe(false);
  f.store.close();
});

test.each(discordContextFixtures)(
  "preserves $name across T3 delivery paths",
  async ({ message: input, markers }) => {
    for (const delivery of ["follow-up", "question", "new-session"]) {
      const f = fixture();
      try {
        if (delivery !== "new-session") await f.start();
        const client: T3Connection = {
          ...f.client,
          async call(name, args) {
            if (name === "t3_pending_request") {
              f.calls.push({ name, args });
              return args.action === "list"
                ? { requestIds: ["context-question"] }
                : {};
            }
            return f.client.call(name, args);
          },
        };
        const registry = new DeveloperTaskRegistry(client, f.store);
        if (delivery === "question") {
          const saved = registry.saved("discord-thread")!;
          saved.t3!.pendingQuestion = {
            requestId: "context-question",
            questionId: "context",
          };
          f.store.save(saved);
        }
        if (delivery === "new-session")
          await registry.start({
            message: input,
            job: {
              ...job,
              request: input.content ?? "",
              requestMessage: toChatbotMessage(input),
            },
            discordRequest: f.discord,
          });
        else await registry.handle(input, "bot", access, f.discord);
        const sent = f.calls
          .filter((call) =>
            delivery === "question"
              ? call.name === "t3_pending_request" &&
                call.args.action === "respond"
              : call.name === "t3_thread_send",
          )
          .at(-1)!;
        const payload =
          delivery === "question"
            ? (sent.args.answers as Record<string, string>).context
            : sent.args.message;
        for (const marker of markers) expect(payload).toContain(marker);
        expect(payload).toContain("Discord routing context (host-provided)");
        expect(payload).toContain(
          "Preserve the origin guild/channel/message IDs",
        );
      } finally {
        f.store.close();
      }
    }
  },
);

test.each(["text", "embed", "reply"])(
  "delivers a forward-only %s follow-up without accompanying text",
  async (contentType) => {
    const f = fixture();
    try {
      await f.start();
      const input = message("", "forward-only");
      const url = "https://www.facebook.com/share/example/";
      const forward: DiscordMessage = {
        ...input,
        message_snapshots: [
          {
            message: {
              timestamp: input.timestamp,
              ...(contentType === "embed"
                ? { embeds: [{ title: "Shared post", url }] }
                : { content: url }),
            },
          },
        ],
      };
      await f.registry.handle(
        contentType === "reply"
          ? { ...input, referenced_message: forward }
          : forward,
        "bot",
        access,
        f.discord,
      );
      const sent = f.calls.filter((call) => call.name === "t3_thread_send");
      expect(sent).toHaveLength(2);
      expect(sent[1]!.args.message).toContain(url);
      expect(sent[1]!.args.message).toContain("[Forwarded message]");
      if (contentType === "embed")
        expect(sent[1]!.args.message).toContain("Shared post");
    } finally {
      f.store.close();
    }
  },
);

test("uses the reachable UI origin for Discord links when MCP uses a Docker hostname", async () => {
  const f = fixture();
  const registry = new DeveloperTaskRegistry(
    { ...f.client, webUrl: "https://oracle.example:8443" },
    f.store,
  );
  await registry.start({
    message: message(job.request),
    job,
    discordRequest: f.discord,
  });
  expect(registry.saved("discord-thread")!.t3!.link).toBe(
    "https://oracle.example:8443/thread/t3-thread",
  );
  expect(
    f.posts.some((post) =>
      post.body?.content?.includes(
        "https://oracle.example:8443/thread/t3-thread",
      ),
    ),
  ).toBe(true);
  f.store.close();
});

test("keeps emoji chunks within Discord's string limit and removes stale chunks after a rewrite", async () => {
  const f = fixture();
  await f.start();
  f.setItems([item(0, "🙂".repeat(2400), "running")]);
  await f.registry.sync(f.registry.saved("discord-thread")!, f.discord);
  const chunks = f.posts.filter((post) => post.body?.content?.includes("🙂"));
  expect(chunks.every((post) => post.body.content.length <= 2000)).toBe(true);
  expect(chunks.map((post) => post.body.content).join("")).toBe(
    "🙂".repeat(2400),
  );
  f.setItems([item(0, "Done.")]);
  await f.registry.sync(f.registry.saved("discord-thread")!, f.discord);
  expect(f.posts.filter((post) => post.method === "DELETE")).toHaveLength(2);
  f.store.close();
});

test("includes forwarded requirements and nearby context when opening the coding session", async () => {
  const f = fixture();
  const input = message("pr", "forwarded-task");
  input.message_snapshots = [
    {
      message: {
        content: "The empty list needs an explanation.",
        timestamp: input.timestamp,
        attachments: [],
      },
    },
  ];
  await f.registry.start({
    message: input,
    job: {
      ...job,
      request: "pr",
      messages: [
        {
          id: "earlier",
          author: "Owner",
          timestamp: input.timestamp,
          content: "Keep the current visual style.",
          attachments: [],
        },
        toChatbotMessage({
          ...discordContextFixtures.find((f) => f.name === "reply to forward")!
            .message,
          id: "earlier-reply",
        }),
        toChatbotMessage({ ...forwardedFilesFixture, id: "earlier-files" }),
      ],
    },
    discordRequest: f.discord,
  });
  const sent = f.calls.find((call) => call.name === "t3_thread_send")!;
  expect(sent.args.message).toContain("The empty list needs an explanation.");
  expect(sent.args.message).toContain("Keep the current visual style.");
  expect(sent.args.message).toContain("embed field marker");
  expect(sent.args.message).toContain("context-image.png");
  expect(sent.args.message).toContain("metadata only");
  expect(sent.args.message).not.toContain("cdn.discordapp.com");
  f.store.close();
});

function relayClock() {
  let pending: { run: () => void; delay: number } | undefined;
  const handle = { unref() {} } as ReturnType<typeof setTimeout>;
  return {
    timers: {
      schedule: ((run: () => void, delay: number) => {
        expect(pending).toBeUndefined();
        pending = { run, delay };
        return handle;
      }) as typeof setTimeout,
      cancel: (() => {
        pending = undefined;
      }) as typeof clearTimeout,
    },
    delay: () => pending?.delay,
    async run() {
      const next = pending!;
      pending = undefined;
      next.run();
      await Bun.sleep(0);
    },
  };
}

test("relay sleeps until a refresh is due and wakes for new Discord work", async () => {
  const clock = relayClock();
  const f = fixture(clock.timers);
  try {
    f.registry.startRelay(f.discord, "owner");
    await Bun.sleep(0);
    expect(clock.delay()).toBe(30_000);
    expect(f.calls).toHaveLength(0);
    await f.start();
    expect(f.calls.some((c) => c.name === "t3_thread_read")).toBe(false);
    const receipt = f.posts.at(-1)!;
    expect(receipt.body.content).toContain("T3 已收到");
    const statusId = f.store.get("discord-thread")?.t3?.statusMessageId;
    expect(statusId).toBeTruthy();
    expect(clock.delay()).toBe(0);
    await clock.run();
    expect(
      f.posts.some(
        (p) => p.method === "PATCH" && p.path.endsWith("/" + statusId),
      ),
    ).toBe(true);
    expect(clock.delay()).toBeGreaterThan(14_000);
    expect(clock.delay()).toBeLessThanOrEqual(15_000);
    f.setStatus("running");
    await f.handle("Continue", "continue-running");
    expect(clock.delay()).toBe(0);
    await clock.run();
    expect(clock.delay()).toBeGreaterThan(2_000);
    expect(clock.delay()).toBeLessThanOrEqual(3_000);
    await f.registry.end("discord-thread", "guild", "owner", f.discord);
    await clock.run();
    expect(clock.delay()).toBe(30_000);
    f.registry.close();
    expect(clock.delay()).toBeUndefined();
  } finally {
    f.registry.close();
    f.store.close();
  }
});

test("relay backs off failed reads without overlapping refreshes", async () => {
  const clock = relayClock();
  const f = fixture(clock.timers);
  try {
    await f.start();
    let reads = 0;
    const call = f.client.call.bind(f.client);
    f.client.call = async (name, args) => {
      if (name === "t3_thread_read") {
        reads++;
        throw new Error("offline");
      }
      return call(name, args);
    };
    // A fresh registry catches up persisted associations immediately.
    const restored = new DeveloperTaskRegistry(
      f.client,
      f.store,
      undefined,
      clock.timers,
    );
    try {
      restored.startRelay(f.discord, "owner");
      restored.startRelay(f.discord, "owner");
      await Bun.sleep(0);
      expect(reads).toBe(1);
      expect(clock.delay()).toBeGreaterThan(29_000);
      expect(clock.delay()).toBeLessThanOrEqual(30_000);
    } finally {
      restored.close();
    }
  } finally {
    f.store.close();
  }
});

test("closing an in-flight relay prevents it from rearming a timer", async () => {
  const clock = relayClock();
  const f = fixture(clock.timers);
  await f.start();
  const call = f.client.call.bind(f.client);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.client.call = async (name, args) => {
    if (name === "t3_thread_read") await blocked;
    return call(name, args);
  };
  const restored = new DeveloperTaskRegistry(
    f.client,
    f.store,
    undefined,
    clock.timers,
  );
  try {
    restored.startRelay(f.discord, "owner");
    await Bun.sleep(0);
    restored.close();
    release();
    await Bun.sleep(0);
    expect(clock.delay()).toBeUndefined();
    restored.startRelay(f.discord, "owner");
    await Bun.sleep(0);
    expect(clock.delay()).toBeGreaterThan(14_000);
  } finally {
    release();
    restored.close();
    f.store.close();
  }
});

test("streaming long replies edits only changed chunks and still repairs rewritten prefixes", async () => {
  const f = fixture();
  try {
    await f.start();
    const prefix = "a".repeat(3_800);
    f.setItems([item(0, `${prefix}first tail`, "running")]);
    await f.registry.sync(f.registry.saved("discord-thread")!, f.discord);
    f.posts.length = 0;
    f.setItems([item(0, `${prefix}first tail grows`, "running")]);
    await f.registry.sync(f.registry.saved("discord-thread")!, f.discord);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]).toMatchObject({
      method: "PATCH",
      body: { content: "first tail grows" },
    });
    f.posts.length = 0;
    f.setItems([
      item(
        0,
        `${"b".repeat(1_900)}${"a".repeat(1_900)}first tail grows`,
        "running",
      ),
    ]);
    await f.registry.sync(f.registry.saved("discord-thread")!, f.discord);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0].body.content).toBe("b".repeat(1_900));
  } finally {
    f.store.close();
  }
});

test("an interrupted chunk rewrite is repaired after restart even if T3 reverts the text", async () => {
  const f = fixture();
  try {
    await f.start();
    const original = `${"a".repeat(1_900)}original tail`;
    f.setItems([item(0, original, "running")]);
    await f.registry.sync(f.registry.saved("discord-thread")!, f.discord);
    f.setItems([item(0, `${"b".repeat(1_900)}changed tail`, "running")]);
    const failTail = (async (path, init) => {
      if ((init?.body as { content?: string })?.content === "changed tail")
        throw new Error("network failure");
      return f.discord(path, init);
    }) as DiscordRequest;
    await expect(
      f.registry.sync(f.registry.saved("discord-thread")!, failTail),
    ).rejects.toThrow("network failure");
    f.posts.length = 0;
    f.setItems([item(0, original, "running")]);
    const restarted = new DeveloperTaskRegistry(f.client, f.store);
    await restarted.sync(restarted.saved("discord-thread")!, f.discord);
    expect(
      f.posts
        .filter((post) => post.method === "PATCH")
        .map((post) => post.body.content),
    ).toEqual(["a".repeat(1_900), "original tail"]);
    expect(
      restarted.saved("discord-thread")!.t3!.relay?.updating,
    ).toBeUndefined();
  } finally {
    f.store.close();
  }
});

test.each(["started", "failed", "empty-chat"] as const)(
  "coding handoff only suppresses the empty-answer fallback after startup: %s",
  async (scenario) => {
    const f = fixture();
    const previousSecret = process.env.MINISAGO_WORKER_BRIDGE_SECRET;
    const secret = "coding-handoff-test-secret-at-least-32-bytes";
    process.env.MINISAGO_WORKER_BRIDGE_SECRET = secret;
    const socket = {
      data: { authenticated: false },
      send: (value: string) => {
        const payload = JSON.parse(value);
        if (payload.type === "job") {
          macAgentBridge.message(
            socket,
            JSON.stringify({
              type: "result",
              jobId: payload.job.id,
              ok: true,
              content: JSON.stringify({ reply: null, reaction: null }),
            }),
          );
        }
      },
      close: () => undefined,
    } as unknown as ServerWebSocket<MacAgentSocketData>;
    try {
      macAgentBridge.open(socket);
      macAgentBridge.message(
        socket,
        JSON.stringify({
          type: "authenticate",
          protocolVersion: CHATBOT_PROTOCOL_VERSION,
          secret,
          workerId: "oracle",
          repositories: [],
        }),
      );
      macAgentBridge.message(
        socket,
        JSON.stringify({
          type: "availability",
          available: true,
          capacity: 1,
        }),
      );
      if (scenario === "failed") f.failSend();
      const request = message("<@bot> pr", `handoff-${scenario}`);
      request.mentions = [{ id: "bot" }];
      expect(
        await handleChatbotMention({
          message: request,
          botUserId: "bot",
          accessConfig: access,
          developerTaskRegistry: f.registry,
          discordRequest: (async (path, init) =>
            path.includes("messages?")
              ? []
              : f.discord(path, init)) as DiscordRequest,
          executionOptions: {
            lazyPreviousTrace: true,
            routeRequest: async () =>
              JSON.stringify(
                scenario === "empty-chat"
                  ? { route: "chat" }
                  : {
                      route: "oracle",
                      repository: "owner/repo",
                      threadTitle: "PR",
                    },
              ),
          },
          guildMemoryStore: {
            ensure: async () => ({ revision: 0, entries: [] }) as never,
            mutate: async () => ({}) as never,
          },
        }),
      ).toBe(true);
      const replies = f.posts.filter(
        (post) => post.method === "POST" && post.path.endsWith("/messages"),
      );
      if (scenario === "started") {
        expect(f.calls.some((call) => call.name === "t3_thread_send")).toBe(
          true,
        );
        expect(Boolean(f.registry.saved("discord-thread"))).toBe(true);
        expect(JSON.stringify(replies)).not.toContain("我剛剛卡住了");
        expect(JSON.stringify(replies)).not.toContain("我這次沒完成");
      } else {
        expect(
          replies.some(
            (post) =>
              post.body.content ===
              (scenario === "failed"
                ? "開發任務可能已經送出，請先查看 T3 的工作階段再決定是否重送。"
                : "我剛剛卡住了 晚點再叫我一次"),
          ),
        ).toBe(true);
      }
      // The router's chat-worker reservation is released even after a handoff.
      const acquired = macAgentBridge.acquireWorkflow(["chat"]);
      expect(acquired.status).toBe("accepted");
      if (acquired.status === "accepted") acquired.workflow.release();
    } finally {
      macAgentBridge.close(socket);
      if (previousSecret === undefined)
        delete process.env.MINISAGO_WORKER_BRIDGE_SECRET;
      else process.env.MINISAGO_WORKER_BRIDGE_SECRET = previousSecret;
      f.store.close();
    }
  },
);

async function questionFixture() {
  const f = fixture();
  await f.start();
  let pending = [
    {
      requestId: "request",
      questions: [
        {
          id: "approach",
          question: "Which approach?",
          options: [
            { label: "Simple", description: "Fewer moving parts" },
            { label: "Detailed" },
          ],
        },
        { id: "link", question: "Which Facebook link?", options: [] },
      ],
    },
  ];
  let failResponse = false;
  const client: T3Connection = {
    ...f.client,
    async call(name, args) {
      if (name !== "t3_pending_request") return f.client.call(name, args);
      f.calls.push({ name, args });
      if (args.action === "list")
        return { requestIds: pending.map((p) => p.requestId) };
      if (args.action === "read")
        return pending.find((p) => p.requestId === args.requestId);
      if (failResponse) throw new Error("network failure");
      pending = pending.filter((p) => p.requestId !== args.requestId);
      return {};
    },
  };
  const registry = new DeveloperTaskRegistry(client, f.store);
  const questions = pending[0]!.questions;
  f.setItems([
    item(0, JSON.stringify(questions), "completed", "user_input_request"),
  ]);
  await registry.sync(registry.saved("discord-thread")!, f.discord);
  const token = Object.keys(
    registry.saved("discord-thread")!.t3!.questionForms!,
  )[0]!;
  const interaction = (
    index = 0,
    type = 5,
    user = "owner",
    fields: any[] = [],
  ) => ({
    id: "interaction",
    application_id: "bot",
    token: "token",
    type,
    channel_id: "discord-thread",
    guild_id: "guild",
    member: { user: { id: user } },
    data: {
      custom_id: `t3-question:${token}:${index}`,
      components: fields.map((component) => ({ type: 18, component })),
    },
  });
  return {
    ...f,
    registry,
    client,
    questions,
    interaction,
    token,
    pending: () => pending,
    clear: () => {
      pending = [];
    },
    fail: () => {
      failResponse = true;
    },
    addOther: () => {
      pending.push({
        requestId: "other",
        questions: [
          { id: "other", question: "Another question?", options: [] },
        ],
      });
    },
  };
}

test("adapts completed async question JSON to cards and native choice/free-text modals", async () => {
  const f = await questionFixture();
  const card = f.posts.at(-1)!.body;
  expect(card.flags).toBe(1 << 15);
  expect(card.content).toBeUndefined();
  expect(card.allowed_mentions).toEqual({ parse: [] });
  expect(card.components[0].type).toBe(17);
  expect(JSON.stringify(card)).toContain("Which Facebook link?");
  expect(JSON.stringify(card)).not.toContain('\\"question\\"');
  await f.registry.handleInteraction(f.interaction(0, 3), "owner", f.discord);
  const modal = f.posts.at(-1)!.body;
  expect(modal.type).toBe(9);
  expect(modal.data.components[1].component).toMatchObject({
    type: 3,
    required: false,
  });
  expect(modal.data.components[1].component.options[0]).toMatchObject({
    label: "Simple",
    value: "0",
    description: "Fewer moving parts",
  });
  expect(modal.data.components[2].component).toMatchObject({
    type: 4,
    required: false,
  });
  await f.registry.handleInteraction(f.interaction(1, 3), "owner", f.discord);
  expect(f.posts.at(-1)!.body.data.components[1].component).toMatchObject({
    type: 4,
    required: true,
  });
  f.store.close();
});

test("collects a multi-question form across restart and submits exactly once", async () => {
  const f = await questionFixture();
  const submit = f.interaction(0, 5, "owner", [
    { type: 3, custom_id: "choice", values: ["0"] },
  ]);
  await f.registry.handleInteraction(submit, "owner", f.discord);
  expect(
    f.registry.saved("discord-thread")!.t3!.questionForms![f.token]!.answers,
  ).toEqual({ approach: "Simple" });
  expect(f.calls.some((c) => c.args.action === "respond")).toBe(false);
  const restored = new DeveloperTaskRegistry(f.client, f.store);
  const last = f.interaction(1, 5, "owner", [
    { type: 4, custom_id: "answer", value: "https://facebook.com/example" },
  ]);
  await Promise.all([
    restored.handleInteraction(last, "owner", f.discord),
    restored.handleInteraction(last, "owner", f.discord),
  ]);
  expect(
    f.calls.filter((c) => c.args.action === "respond").map((c) => c.args),
  ).toEqual([
    {
      action: "respond",
      threadId: "t3-thread",
      requestId: "request",
      answers: { approach: "Simple", link: "https://facebook.com/example" },
    },
  ]);
  const edits = f.posts.filter(
    (p) => p.method === "PATCH" && p.path.startsWith("/channels/"),
  );
  expect(JSON.stringify(edits.at(-1)!.body)).not.toContain("t3-question:");
  expect(f.calls.filter((c) => c.name === "t3_thread_send")).toHaveLength(1);
  f.store.close();
});

test.each([
  "other-user",
  "wrong-guild",
  "wrong-channel",
  "changed-owner",
  "bot",
  "stale",
  "changed-questions",
  "invalid-choice",
  "empty",
])("rejects invalid question submissions: %s", async (mode) => {
  const f = await questionFixture();
  const event = f.interaction(0, 5, mode === "other-user" ? "other" : "owner", [
    {
      type: 3,
      custom_id: "choice",
      values: [mode === "invalid-choice" ? "100" : "0"],
    },
  ]);
  if (mode === "wrong-guild") event.guild_id = "other";
  if (mode === "wrong-channel") event.channel_id = "other";
  if (mode === "bot") (event.member.user as any).bot = true;
  if (mode === "stale") f.clear();
  if (mode === "changed-questions")
    f.pending()[0]!.questions[0]!.question = "Changed?";
  if (mode === "empty") event.data.components = [];
  await f.registry.handleInteraction(
    event,
    mode === "changed-owner" ? "other" : "owner",
    f.discord,
  );
  expect(f.calls.some((c) => c.args.action === "respond")).toBe(false);
  expect(
    f.registry.saved("discord-thread")!.t3!.questionForms![f.token]!.answers,
  ).toEqual({});
  f.store.close();
});

test("keeps ambiguous response failures from being submitted again", async () => {
  const f = await questionFixture();
  f.fail();
  await f.registry.handleInteraction(
    f.interaction(0, 5, "owner", [
      { type: 4, custom_id: "answer", value: "Custom approach" },
    ]),
    "owner",
    f.discord,
  );
  const event = f.interaction(1, 5, "owner", [
    { type: 4, custom_id: "answer", value: "A link" },
  ]);
  await f.registry.handleInteraction(event, "owner", f.discord);
  await f.registry.handleInteraction(event, "owner", f.discord);
  expect(f.calls.filter((c) => c.args.action === "respond")).toHaveLength(1);
  expect(JSON.stringify(f.posts)).toContain("could not be confirmed");
  f.store.close();
});

test("matches concurrent requests by question content and does not attach unrelated controls", async () => {
  const f = await questionFixture();
  f.addOther();
  f.setItems([
    item(1, JSON.stringify(f.questions), "completed", "user_input_request"),
  ]);
  await f.registry.sync(f.registry.saved("discord-thread")!, f.discord);
  expect(
    Object.values(f.registry.saved("discord-thread")!.t3!.questionForms!).every(
      (f) => f.requestId === "request",
    ),
  ).toBe(true);
  f.setItems([
    item(
      2,
      JSON.stringify([{ id: "old", question: "Old question?" }]),
      "completed",
      "user_input_request",
    ),
  ]);
  await f.registry.sync(f.registry.saved("discord-thread")!, f.discord);
  expect(JSON.stringify(f.posts.at(-1)!.body)).not.toContain("t3-question:");
  expect(JSON.stringify(f.posts.at(-1)!.body)).toContain("Old question?");
  f.store.close();
});

test.each(["proposed_plan", "error", "approval_request"])(
  "renders %s as a structured card with a T3 link",
  async (type) => {
    const f = fixture();
    await f.start();
    f.setItems([item(0, "Details @everyone", "completed", type)]);
    await f.registry.sync(f.registry.saved("discord-thread")!, f.discord);
    const card = f.posts.at(-1)!.body;
    expect(card.components[0].type).toBe(17);
    expect(card.allowed_mentions).toEqual({ parse: [] });
    expect(JSON.stringify(card)).toContain("Open in T3");
    expect(JSON.stringify(card)).not.toContain("t3-question:");
    expect(f.calls.some((c) => c.name === "t3_pending_request")).toBe(false);
    f.store.close();
  },
);

test("acknowledges form submission before contacting T3", async () => {
  const f = await questionFixture();
  const start = f.posts.length;
  const registry = new DeveloperTaskRegistry(
    {
      ...f.client,
      async call(name, args) {
        expect(f.posts[start]?.body).toEqual({
          type: 5,
          data: { flags: 1 << 6 },
        });
        return f.client.call(name, args);
      },
    },
    f.store,
  );
  await registry.handleInteraction(
    f.interaction(0, 5, "owner", [
      { type: 4, custom_id: "answer", value: "Another approach" },
    ]),
    "owner",
    f.discord,
  );
  f.store.close();
});

test("owner MCP opens a linked sibling without a worker lease or stopping its current task", async () => {
  const { handleChatbotMcpRequest } = await import("./mcp");
  const f = fixture();
  await f.start();
  const initialPostCount = f.posts.length;
  const discord = (async (path, init) => {
    if (path === "/channels/discord-thread" && !init?.method)
      return { type: 11, parent_id: "parent" };
    if (path === "/channels/parent") return { type: 0 };
    if (path.includes("/messages") && !init?.method) return [];
    return f.discord(path, init);
  }) as DiscordRequest;
  let response: any;
  let token = "";
  const request = (origin = "origin") =>
    withDeveloperMcpSession(
      message("open sibling", origin),
      "bot",
      discord,
      access,
      async (session) => {
        token = session.token;
        const result = await handleChatbotMcpRequest(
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
              method: "tools/call",
              params: {
                name: "open_developer_thread",
                arguments: {
                  task: "Fix server memory access",
                  repository: "owner/repo",
                  title: "Memory",
                },
              },
            }),
          }),
        );
        response = await result.json();
      },
      undefined,
      undefined,
      f.registry,
    );
  await request();
  expect(response.result.structuredContent.status).toBe("complete");
  const siblingId = response.result.structuredContent.threadId;
  expect(siblingId).toBeTruthy();
  expect(siblingId).not.toBe("discord-thread");
  expect(
    f.posts
      .slice(initialPostCount)
      .some(
        (post) =>
          post.path === `/channels/${siblingId}/messages` &&
          post.body?.content?.includes("Open in T3"),
      ),
  ).toBe(true);
  expect(
    f.posts
      .slice(initialPostCount)
      .some(
        (post) =>
          post.path === "/channels/discord-thread/messages" &&
          post.method === "POST",
      ),
  ).toBe(false);
  expect(
    (
      await handleChatbotMcpRequest(
        new Request("http://localhost/api/chatbot/mcp", {
          headers: { Authorization: `Bearer ${token}` },
        }),
      )
    ).status,
  ).toBe(401);
  expect(f.store.list()).toHaveLength(2);
  expect(Boolean(f.registry.saved("discord-thread"))).toBe(true);
  expect(
    f.calls.filter((call) => call.name === "t3_thread_launch"),
  ).toHaveLength(2);
  expect(f.calls.some((call) => call.name === "t3_thread_interrupt")).toBe(
    false,
  );
  const sent = f.calls.filter((call) => call.name === "t3_thread_send");
  expect(JSON.stringify(sent.at(-1))).toContain("Fix server memory access");
  await request();
  expect(f.store.list()).toHaveLength(2);
  expect(response.result.structuredContent.threadId).toBe(siblingId);
  await request("another-origin");
  const second = response.result.structuredContent.threadId;
  expect(second).toBeTruthy();
  expect(second).not.toBe(siblingId);
  await request("another-origin");
  expect(response.result.structuredContent.threadId).toBe(second);
  expect(f.store.list()).toHaveLength(3);
  f.store.close();
});

test("a sibling from the original channel does not reuse its message-attached thread", async () => {
  const calls: string[] = [];
  await createDeveloperThread(
    message("task"),
    "Sibling",
    (async (path) => {
      calls.push(path);
      return { id: "sibling", type: 0 };
    }) as DiscordRequest,
    true,
  );
  expect(calls).toEqual([
    "/channels/discord-thread",
    "/channels/discord-thread/threads",
  ]);
});

test("model lookup separates project defaults from linked threads and fails closed on identity changes", async () => {
  const f = fixture();
  const call = f.client.call;
  f.client.call = async (name, args) => {
    const result = (await call(name, args)) as any;
    if (name === "t3_project_list")
      result.projects[0].defaultModelSelection = {
        model: "default-model",
        options: [
          { id: "reasoningEffort", value: "medium" },
          { id: "private", value: "hidden" },
        ],
      };
    return result;
  };
  expect(await f.registry.inspectCodingModel(undefined, "owner/repo")).toEqual({
    source: "project_default",
    repository: "owner/repo",
    model: "default-model",
    reasoningEffort: "medium",
  });
  expect(f.calls.map((c) => c.name)).toEqual(["t3_project_list"]);
  await f.start();
  const task = f.registry.saved("discord-thread");
  expect(await f.registry.inspectCodingModel(task)).toEqual({
    source: "linked_thread",
    repository: "owner/repo",
    model: "project-model",
  });
  f.client.call = async (name, args) => {
    const result = (await call(name, args)) as T3ThreadRead;
    result.thread.projectId = "another";
    return result;
  };
  expect(await f.registry.inspectCodingModel(task)).toEqual({
    status: "unavailable",
  });
  f.store.close();
});

test("model lookup keeps missing defaults and offline T3 unknown", async () => {
  const f = fixture();
  expect(await f.registry.inspectCodingModel(undefined, "owner/repo")).toEqual({
    status: "unknown_default",
    repository: "owner/repo",
  });
  f.client.call = async () => {
    throw new Error("private connection details");
  };
  expect(
    await new DeveloperTaskRegistry(f.client, f.store).inspectCodingModel(
      undefined,
    ),
  ).toEqual({ status: "unavailable" });
  f.store.close();
});

test("mirrors direct T3 web and mobile input with the owner's guild identity without echoing Discord or other threads", async () => {
  const f = fixture();
  try {
    await f.start();
    const user = (position: number, creationSource: string) => ({
      ...item(
        position,
        `<@123> input ${position}`,
        "completed",
        "user_message",
      ),
      createdBy: "user",
      creationSource,
    });
    f.setItems([
      user(1, "mcp"),
      { ...user(2, "web"), createdBy: "agent" },
      { ...user(3, "web"), sourceThreadId: "other" },
      { ...user(4, "mobile"), visibility: "hidden" },
      user(5, "web"),
      user(6, "mobile"),
      item(7, "response"),
    ]);
    const sent: any[] = [];
    const discord = (async (path, options) => {
      if (path === "/guilds/guild/members/owner")
        return {
          nick: "Nickname",
          avatar: "guildavatar",
          user: { id: "owner", username: "User", avatar: "avatar" },
        };
      if (path === "/channels/discord-thread")
        return { guild_id: "guild", parent_id: "parent" };
      if (path === "/users/@me") return { id: "bot" };
      if (path === "/channels/parent/webhooks")
        return [
          {
            name: "MiniSago T3",
            user: { id: "other" },
            id: "bad",
            token: "bad",
          },
          {
            name: "MiniSago T3",
            user: { id: "bot" },
            id: "hook",
            token: "token",
          },
        ];
      if (path.startsWith("/webhooks/")) {
        sent.push({ path, ...options });
        return { id: "sent-" + sent.length };
      }
      return f.discord(path, options);
    }) as DiscordRequest;
    await f.registry.sync(f.registry.saved("discord-thread")!, discord);
    const restored = new DeveloperTaskRegistry(f.client, f.store);
    await restored.sync(restored.saved("discord-thread")!, discord);
    expect(sent.map((s) => s.body.content)).toEqual([
      "<@123> input 5",
      "<@123> input 6",
    ]);
    expect(sent[0]).toMatchObject({
      path: "/webhooks/hook/token?wait=true&thread_id=discord-thread",
      authenticated: false,
      body: {
        username: "Nickname",
        avatar_url:
          "https://cdn.discordapp.com/guilds/guild/users/owner/avatars/guildavatar.png?size=128",
        allowed_mentions: { parse: [] },
      },
    });
    expect(f.posts.at(-1)?.body.content).toBe("response");
    expect(JSON.stringify(f.store.get("discord-thread"))).not.toContain(
      "/webhooks/",
    );
  } finally {
    f.store.close();
  }
});

test("T3 input uses a named embed when webhooks are forbidden and leaves subsequent replies deliverable", async () => {
  const f = fixture();
  try {
    await f.start();
    f.setItems([
      {
        ...item(1, "from T3", "completed", "user_message"),
        createdBy: "user",
        creationSource: "web",
      },
      item(2, "answer"),
    ]);
    const discord = (async (path, options) => {
      if (path === "/guilds/guild/members/owner")
        return {
          user: { id: "owner", global_name: "Global Name", avatar: "avatar" },
        };
      if (path === "/channels/discord-thread")
        return { guild_id: "guild", parent_id: "parent" };
      if (path === "/users/@me") return { id: "bot" };
      if (path === "/channels/parent/webhooks")
        throw new Error("403 Forbidden");
      return f.discord(path, options);
    }) as DiscordRequest;
    await f.registry.sync(f.registry.saved("discord-thread")!, discord);
    expect(f.posts.at(-2)?.body).toMatchObject({
      allowed_mentions: { parse: [] },
      embeds: [
        {
          author: {
            name: "Global Name",
            icon_url:
              "https://cdn.discordapp.com/avatars/owner/avatar.png?size=128",
          },
          description: "from T3",
        },
      ],
    });
    expect(f.posts.at(-1)?.body.content).toBe("answer");
  } finally {
    f.store.close();
  }
});

test("accepted work stays accepted if the first activity read fails", async () => {
  const f = fixture();
  const call = f.client.call.bind(f.client);
  f.client.call = async (name, args) => {
    if (name === "t3_thread_read") throw Error("offline");
    return call(name, args);
  };
  try {
    await f.start();
    expect(f.calls.filter((c) => c.name === "t3_thread_send")).toHaveLength(1);
    expect(f.store.get("discord-thread")?.t3?.threadId).toBe("t3-thread");
  } finally {
    f.store.close();
  }
});

test("relay limits concurrent reads and refills capacity before a slow read finishes", async () => {
  const clock = relayClock();
  const f = fixture(clock.timers);
  const gate = Promise.withResolvers<void>();
  try {
    const task = await f.start();
    for (let i = 0; i < 6; i++) f.store.save({ ...task, threadId: String(i) });
    const registry = new DeveloperTaskRegistry(
      f.client,
      f.store,
      undefined,
      clock.timers,
    );
    const original = f.client.call.bind(f.client);
    let reads = 0;
    f.client.call = async (name, args) => {
      if (name === "t3_thread_read" && ++reads === 1) await gate.promise;
      return original(name, args);
    };
    registry.startRelay(f.discord, "owner");
    await Bun.sleep(0);
    expect(reads).toBe(5);
    await clock.run();
    expect(reads).toBe(7);
    gate.resolve();
    await Bun.sleep(0);
    registry.close();
  } finally {
    gate.resolve();
    f.store.close();
  }
});

test("relay resumes after a lost chunk deletion acknowledgement", async () => {
  const f = fixture();
  try {
    await f.start();
    f.setItems([item(0, "x".repeat(2200), "running")]);
    await f.registry.sync(f.registry.saved("discord-thread")!, f.discord);
    f.setItems([item(0, "done"), item(1, "later")]);
    const sync = (failure: string) => {
      const registry = new DeveloperTaskRegistry(f.client, f.store);
      const discord = (async (path, init) => {
        if (init?.method === "DELETE") throw new Error(failure);
        return f.discord(path, init);
      }) as DiscordRequest;
      return registry.sync(registry.saved("discord-thread")!, discord);
    };
    await expect(sync("response lost")).rejects.toThrow("response lost");
    await expect(sync("403 forbidden")).rejects.toThrow("403");
    await expect(sync('404 {"code":10003}')).rejects.toThrow("404");
    expect(f.posts.some((post) => post.body?.content === "later")).toBe(false);
    await sync('404 {"code":10008,"message":"Unknown Message"}');
    await sync("unexpected retry");
    expect(
      f.posts.filter((post) => post.body?.content === "later"),
    ).toHaveLength(1);
  } finally {
    f.store.close();
  }
});
