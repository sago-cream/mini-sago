import { expect, test } from "bun:test";
import { createDiscordRequest } from "../discord/api/request";
import { ActiveTurn, ActiveTurns } from "./active-turn";
import type { DiscordRequest } from "./chatbot-context";
import { postChatbotResponse } from "./response-delivery";

const source = {
  id: "source",
  channel_id: "c",
  guild_id: "g",
  timestamp: "",
  author: { id: "alice" },
};
function fixture(type = 0, denied = false) {
  const active = new ActiveTurns(),
    turn = new ActiveTurn("alice", "source");
  active.bind("c", turn);
  const calls: { path: string; body: any }[] = [];
  const request: DiscordRequest = async <T>(
    path: string,
    options?: Parameters<DiscordRequest>[1],
  ) => {
    calls.push({ path, body: options?.body });
    if (path === "/channels/c") return { type } as T;
    if (path.endsWith("/threads")) {
      if (denied) throw Error("403");
      return { id: "thread" } as T;
    }
    return { id: "notice" } as T;
  };
  const send = (n: number, post = request) =>
    postChatbotResponse(
      source,
      Array.from({ length: n }, (_, i) => String(i)),
      post,
      [],
      () => source.id,
      undefined,
      turn,
      active,
    );
  return { active, turn, calls, send, request };
}

test("15 posts stay in channel, 16 open a thread on an explanation first", async () => {
  const short = fixture();
  await short.send(15);
  expect(short.calls).toHaveLength(15);
  expect(short.calls.every((c) => c.path === "/channels/c/messages")).toBe(
    true,
  );
  const long = fixture();
  await long.send(16);
  expect(long.calls[1]?.body.content).toContain("很長");
  expect(long.calls[2]?.path).toBe("/channels/c/messages/notice/threads");
  expect(long.calls.slice(3).map((c) => c.path)).toEqual(
    Array(16).fill("/channels/thread/messages"),
  );
  expect(long.calls[3]?.body.message_reference).toBeUndefined();
});
test("existing threads and DMs never create nested or public threads", async () => {
  const f = fixture(12);
  await f.send(16);
  expect(f.calls.slice(1).every((c) => c.path === "/channels/c/messages")).toBe(
    true,
  );
  f.calls.length = 0;
  await postChatbotResponse(
    { ...source, guild_id: undefined },
    Array(16).fill("x"),
    f.request,
    [],
    () => source.id,
  );
  expect(f.calls).toHaveLength(16);
});
test("denied thread creation preserves every paragraph in compact form", async () => {
  const f = fixture(0, true);
  await f.send(16);
  expect(f.calls).toHaveLength(5);
  expect(f.calls.at(-1)?.body.content.split("\n\n")).toEqual(
    Array.from({ length: 16 }, (_, i) => String(i)),
  );
});
test("stop in the new thread interrupts remaining posts", async () => {
  const f = fixture();
  await f.send(16, async (path, init) => {
    if (path === "/channels/thread/messages")
      await f.active.intercept(
        { ...source, channel_id: "thread", content: "算了" },
        null,
        "owner",
        f.request,
      );
    return f.request(path, init);
  });
  expect(f.calls).toHaveLength(4);
});
test("only requester, owner and moderators can stop someone else's reply", async () => {
  for (const [id, bits, expected] of [
    ["alice", 0, true],
    ["bob", 0, false],
    ["mod", 9216, true],
    ["owner", 0, true],
  ] as const) {
    const f = fixture();
    const request: DiscordRequest = async (path) =>
      (path.endsWith("/roles")
        ? [{ id: "g", permissions: String(bits) }]
        : {}) as never;
    await f.active.intercept(
      { ...source, author: { id }, member: { roles: [] } },
      "stop",
      "owner",
      request,
    );
    expect(f.turn.signal.aborted).toBe(expected);
  }
});
test("a correction cancels a pending job but cannot replay a write or cancel T3", async () => {
  const f = fixture();
  const job = f.turn.waitFor({
    cancel: () => {
      cancelled = true;
      return true;
    },
    result: Promise.resolve("ok"),
  });
  let cancelled = false;
  await f.active.intercept(
    { ...source, content: "啊 是大阪" },
    null,
    "owner",
    f.request,
  );
  await job;
  expect(cancelled).toBe(true);
  expect(f.turn.corrections).toEqual(["啊 是大阪"]);
  expect(f.turn.beginAction()).toBe(false);
  const second = fixture();
  second.turn.beginAction();
  expect(
    await second.active.intercept(
      source,
      "更正：大阪",
      "owner",
      second.request,
    ),
  ).toBe(false);
  second.turn.detached = true;
  expect(
    await second.active.intercept(source, "stop", "owner", second.request),
  ).toBe(false);
  expect(second.turn.signal.aborted).toBe(false);
});
test("other members can request fewer posts without cancelling", async () => {
  const f = fixture();
  await f.active.intercept(
    { ...source, author: { id: "bob" } },
    "不要洗頻",
    "owner",
    f.request,
  );
  await f.send(10);
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]?.body.content).toContain("9");
});

test("the worker receives the correction and only the revised answer is delivered", async () => {
  const { spyOn } = await import("bun:test");
  const { macAgentBridge } = await import("./bridge");
  const { handleChatbotMention } = await import("./chatbot");
  const active = new ActiveTurns();
  const requests: string[] = [],
    replies: string[] = [];
  const first = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<import("./bridge").MacAgentJobResult>();
  let releases = 0;
  const lease = spyOn(macAgentBridge, "acquireWorkflow").mockImplementation(
    () => ({
      status: "accepted",
      workflow: {
        availableRepositories: [],
        stop: () => false,
        route: () => ({ status: "accepted" }),
        release: () => {
          releases++;
        },
        dispatch(job) {
          requests.push(job.request);
          first.resolve();
          return {
            status: "accepted",
            cancel() {
              pending.resolve({
                ok: false,
                failureKind: "internal",
                error: "cancelled",
              });
              return true;
            },
            result:
              requests.length === 1
                ? pending.promise
                : Promise.resolve({
                    ok: true,
                    content: JSON.stringify({
                      reply: "大阪",
                      reaction: null,
                      referenceResolution: [],
                    }),
                  }),
          };
        },
      },
    }),
  );
  const discord: DiscordRequest = async (path, init) => {
    if (path.endsWith("/messages") && init?.method === "POST")
      replies.push((init.body as { content: string }).content);
    return [] as never;
  };
  try {
    const answer = handleChatbotMention({
      message: { ...source, content: "<@bot> Tokyo" },
      botUserId: "bot",
      discordRequest: discord,
      accessConfig: {
        ownerUserId: "owner",
        channelIds: new Set(["c"]),
        guildIds: new Set(),
        roleIds: new Set(),
      },
      executionOptions: {
        activeTurns: active,
        lazyPreviousTrace: true,
        latestMessageId: () => source.id,
      },
      guildMemoryStore: {
        ensure: async () => ({ entries: [] }) as never,
        mutate: async () => {
          throw Error();
        },
      },
    });
    await first.promise;
    await active.intercept(
      { ...source, id: "correction", content: "啊 是大阪" },
      null,
      "owner",
      discord,
    );
    await answer;
    expect(requests).toEqual(["Tokyo", "Tokyo\n啊 是大阪"]);
    expect(replies).toEqual(["大阪"]);
    expect(releases).toBe(2);
    expect(await active.intercept(source, "stop", "owner", discord)).toBe(
      false,
    );
  } finally {
    lease.mockRestore();
  }
});

test("stopping during a Discord 429 wait prevents stale text and upload retries", async () => {
  const original = globalThis.fetch;
  try {
    for (const files of [
      [],
      [{ filename: "a.txt", contentType: "text/plain", data: "YQ==", size: 1 }],
    ]) {
      const { turn } = fixture();
      let calls = 0;
      globalThis.fetch = (async (_input) => {
        calls++;
        return calls === 1
          ? Response.json({ retry_after: 60 }, { status: 429 })
          : Response.json({ id: "stale" });
      }) as typeof fetch;
      const request = createDiscordRequest("offline", (event) => {
        if (event.name === "http.rate_limit_wait" && event.phase === "start")
          queueMicrotask(() => turn.controller.abort());
      });
      await expect(
        postChatbotResponse(
          source,
          ["first", "next"],
          request,
          files,
          () => source.id,
          undefined,
          turn,
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(calls).toBe(1);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("a stop preserves the receipt for an already submitted paragraph", async () => {
  const original = globalThis.fetch;
  const { turn } = fixture();
  const sent: string[] = [];
  globalThis.fetch = (async (_, init) => {
    turn.controller.abort();
    expect(init?.signal?.aborted).toBe(false);
    return Response.json({ id: "sent" });
  }) as typeof fetch;
  try {
    await postChatbotResponse(
      source,
      ["first", "next"],
      createDiscordRequest("offline"),
      [],
      () => source.id,
      (message) => sent.push(message.id),
      turn,
    );
    expect(sent).toEqual(["sent"]);
  } finally {
    globalThis.fetch = original;
  }
});
