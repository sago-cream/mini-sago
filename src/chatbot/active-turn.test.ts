import { expect, test } from "bun:test";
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

test("30 posts stay in channel, 31 open a thread on an explanation first", async () => {
  const short = fixture();
  await short.send(30);
  expect(short.calls).toHaveLength(30);
  expect(short.calls.every((c) => c.path === "/channels/c/messages")).toBe(
    true,
  );
  const long = fixture();
  await long.send(31);
  expect(long.calls[1]?.body.content).toContain("很長");
  expect(long.calls[2]?.path).toBe("/channels/c/messages/notice/threads");
  expect(long.calls.slice(3).map((c) => c.path)).toEqual(
    Array(31).fill("/channels/thread/messages"),
  );
  expect(long.calls[3]?.body.message_reference).toBeUndefined();
});
test("existing threads and DMs never create nested or public threads", async () => {
  const f = fixture(12);
  await f.send(31);
  expect(f.calls.slice(1).every((c) => c.path === "/channels/c/messages")).toBe(
    true,
  );
  f.calls.length = 0;
  await postChatbotResponse(
    { ...source, guild_id: undefined },
    Array(31).fill("x"),
    f.request,
    [],
    () => source.id,
  );
  expect(f.calls).toHaveLength(31);
});
test("denied thread creation preserves every paragraph in compact form", async () => {
  const f = fixture(0, true);
  await f.send(31);
  expect(f.calls).toHaveLength(5);
  expect(f.calls.at(-1)?.body.content.split("\n\n")).toEqual(
    Array.from({ length: 31 }, (_, i) => String(i)),
  );
});
test("stop in the new thread interrupts remaining posts", async () => {
  const f = fixture();
  await f.send(31, async (path, init) => {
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
