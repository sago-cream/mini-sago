import { MirrorQueue } from "./mirror-delivery";
import { test, expect, spyOn } from "bun:test";
import type { DiscordRequest } from "./api/request";
import { MirrorRelay } from "./mirror-relay";
import { postChatbotResponse } from "../chatbot/chatbot";
const human = {
  id: "1",
  channel_id: "a",
  guild_id: "A",
  timestamp: "",
  content: "hi",
  author: { id: "123456789012345678", username: "熱帶西米露" },
};
const other = {
  ...human,
  id: "2",
  channel_id: "b",
  guild_id: "B",
  author: { id: "234567890123456789", username: "Nick" },
};
function fixture(failures: string[] = [], ids = ["a", "b"]) {
  const calls: {
    path: string;
    body?: unknown;
    method?: string;
    formData?: FormData;
  }[] = [];
  const request: DiscordRequest = async <T>(
    path: string,
    options?: Parameters<DiscordRequest>[1],
  ) => {
    if (path.includes("/members/search")) return [] as T;
    calls.push({ path, ...options });
    const failure = failures.shift();
    if (failure) throw Error(failure);
    return { id: "sent" + calls.length } as T;
  };
  const relay = new MirrorRelay(
    request,
    ids.map((id) => ({ id, guild_id: id.toUpperCase() })),
    new Map(ids.map((id) => [id, { id, token: "token" }])),
    () => true,
  );
  return { relay, calls };
}
test("replies resolve either side of a pair without quoting unshared history", async () => {
  const { relay, calls } = fixture();
  void relay.forward(human);
  await relay.forward({
    ...other,
    type: 19,
    message_reference: { message_id: "sent1" },
    content: "@熱帶西米露",
  });
  expect(calls[1]).toMatchObject({
    path: "/channels/a/messages",
    body: {
      content: "**Nick** · <@123456789012345678>",
      message_reference: { message_id: "1" },
      allowed_mentions: { users: [human.author.id], replied_user: false },
    },
  });
  expect(relay.isHumanReply("sent2")).toBe(true);
  await relay.forward({
    ...human,
    id: "3",
    type: 19,
    message_reference: { message_id: "1" },
  });
  expect(calls[2].body).toMatchObject({
    message_reference: { message_id: "sent1" },
  });
  await relay.forward({
    ...human,
    id: "4",
    type: 19,
    referenced_message: { ...other, id: "old", content: "private history" },
  });
  expect(calls[3].body).toMatchObject({
    content: "-# ↪ Replying to Nick · outside mirror\nhi",
  });
});
test("one chatbot answer per part, only for a mirrored request", async () => {
  const { relay, calls } = fixture();
  await relay.forward(human);
  await relay.forward(human);
  const bot = {
    ...human,
    id: "bot",
    author: { id: "123456789012345679", username: "Sago", bot: true },
  };
  await relay.forward(bot);
  await relay.forward(bot, "old");
  let done;
  await postChatbotResponse(
    human,
    ["alpha", "beta"],
    async <T>(_path: string, options?: Parameters<DiscordRequest>[1]) => {
      const { content } = options?.body as { content: string };
      return { ...bot, id: content, content } as T;
    },
    [],
    () => human.id,
    (sent) => {
      done = relay.forward(sent, human.id);
    },
  );
  await done;
  expect(calls).toHaveLength(3);
  expect(calls[1]).toMatchObject({
    path: "/channels/b/messages",
    body: { content: "alpha", message_reference: { message_id: "sent1" } },
  });
  expect(calls[2].body).toMatchObject({ content: "beta" });
});
test("edits resize copies, delete only propagates from the original", async () => {
  const { relay, calls } = fixture();
  void relay.forward({ ...human, content: "a".repeat(2001) });
  await relay.update({ id: "1", channel_id: "a", content: "edited" });
  expect(calls[2]).toMatchObject({
    method: "PATCH",
    path: "/webhooks/b/token/messages/sent1",
    body: { content: "edited" },
  });
  expect(calls[3]).toMatchObject({
    method: "DELETE",
    path: "/webhooks/b/token/messages/sent2",
  });
  await relay.remove("a", "1");
  expect(calls[4]).toMatchObject({
    method: "DELETE",
    path: "/webhooks/b/token/messages/sent1",
  });
  await relay.forward(other);
  await relay.remove("a", "sent6");
  await relay.update({ ...other, content: "don't resurrect" });
  expect(calls).toHaveLength(6);
});
test("custom emoji, stickers, quoted snapshots and polls retain context without new pings", async () => {
  const { relay, calls } = fixture();
  await relay.forward({
    ...human,
    content: "<:InaTakOMG:955989181396557894>",
    sticker_items: [{ id: "45", name: "Wave", format_type: 4 }],
    message_reference: { type: 1, message_id: "old" },
    message_snapshots: [
      { message: { timestamp: "", content: "<@123456789012345678>\nsecond" } },
    ],
    poll: {
      question: { text: "Tea?" },
      answers: [{ poll_media: { text: "Yes" } }],
    },
  });
  expect(calls[0].body).toMatchObject({
    content:
      ":InaTakOMG:\n-# ↪ Sticker\n> Wave\n-# ↪ Forwarded\n> <@123456789012345678>\n> second\n-# ↪ Poll\n> Tea?\n> Yes",
    allowed_mentions: { users: [] },
    embeds: [
      { image: { url: "https://media.discordapp.net/stickers/45.gif" } },
      {
        image: {
          url: "https://cdn.discordapp.com/emojis/955989181396557894.png",
        },
      },
    ],
  });
});
test("ambiguous participant names, code and mass mentions stay literal", async () => {
  const { relay, calls } = fixture();
  await relay.forward(human);
  await relay.forward({
    ...human,
    id: "3",
    author: { ...human.author, id: "123456789012345677" },
  });
  const content = "@熱帶西米露 @here @everyone `@123456789012345678`";
  await relay.forward({ ...other, content });
  expect(calls[2].body).toMatchObject({
    content,
    allowed_mentions: { parse: [], users: [] },
  });
});
test("uploads Discord files, falls back to links on rejection", async () => {
  const { relay, calls } = fixture(["413 too large"]);
  const url = "https://cdn.discordapp.com/attachments/1/2/x.txt";
  const mock = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("abc"),
  );
  try {
    await relay.forward({
      ...human,
      attachments: [{ id: "2", url, filename: "x.txt", size: 3 }],
    });
    expect(await (calls[0].formData?.get("files[0]") as Blob).text()).toBe(
      "abc",
    );
    expect(calls[1].body).toMatchObject({ content: "hi\n" + url });
  } finally {
    mock.mockRestore();
  }
});
test("transient errors retry and permanent failures do not stop forwarding", async () => {
  const { relay, calls } = fixture(["503 unavailable", "400 bad message"]);
  await relay.forward(human);
  await relay.forward(other);
  expect(calls).toHaveLength(3);
  expect(calls[2].path).toBe("/webhooks/a/token?wait=true");
});

test("rejected replies use a local link and rejected emoji embeds become links", async () => {
  const { relay, calls } = fixture([
    "",
    "403 missing history",
    "",
    "403 missing embeds",
  ]);
  await relay.forward(human);
  await relay.forward({
    ...other,
    type: 19,
    message_reference: { message_id: "sent1" },
  });
  expect(calls[2]).toMatchObject({
    path: "/webhooks/a/token?wait=true",
    body: {
      content:
        "-# ↪ Replying to [熱帶西米露](<https://discord.com/channels/A/a/1>)\nhi",
    },
  });
  await relay.forward({
    ...human,
    id: "3",
    content: "<a:wave:955989181396557894>",
  });
  expect(calls[4].body).toMatchObject({
    content: ":wave:\nhttps://cdn.discordapp.com/emojis/955989181396557894.gif",
    embeds: [],
  });
});
test("adding a chunk on edit never sends a fresh ping", async () => {
  const { relay, calls } = fixture();
  await relay.forward(human);
  await relay.update({
    ...human,
    content: "a".repeat(2000) + " @234567890123456789",
  });
  expect(calls[2]).toMatchObject({
    method: "POST",
    body: {
      content: " <@234567890123456789>",
      allowed_mentions: { users: [] },
    },
  });
});

test("a local deletion detaches all chunks even when an edit is already queued", async () => {
  const { relay, calls } = fixture();
  await relay.forward({ ...human, content: "a".repeat(3000) });
  void relay.remove("b", "sent1");
  await relay.update({ ...human, content: "replacement" });
  await relay.remove("a", human.id);
  expect(calls).toHaveLength(2);
});

test("bounds queued work and preserves ordering within each source", async () => {
  const queue = new MirrorQueue(2, 3);
  const order: string[] = [];
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = queue.enqueue("source", async () => {
    order.push("first");
    await blocked;
  });
  const second = queue.enqueue("source", async () => {
    order.push("second");
  });
  const other = queue.enqueue("other", async () => {
    order.push("other");
  });
  expect(queue.enqueue("third", async () => {})).toBeUndefined();
  await other;
  expect(order).toEqual(["first", "other"]);
  release();
  await Promise.all([first, second]);
  expect(order).toEqual(["first", "other", "second"]);
});

test("group replies target the original and sibling copies, including MiniSago answers", async () => {
  const { relay, calls } = fixture([], ["a", "b", "c"]);
  await relay.forward(human);
  await relay.forward({
    ...other,
    type: 19,
    message_reference: { message_id: "sent1" },
  });
  expect(calls.slice(2)).toMatchObject([
    {
      path: "/channels/a/messages",
      body: { message_reference: { message_id: human.id } },
    },
    {
      path: "/channels/c/messages",
      body: { message_reference: { message_id: "sent2" } },
    },
  ]);
  await relay.forward(
    { ...other, id: "answer", author: { ...other.author, bot: true } },
    other.id,
  );
  expect(calls.slice(4)).toMatchObject([
    { body: { message_reference: { message_id: "sent3" } } },
    { body: { message_reference: { message_id: "sent4" } } },
  ]);
  await relay.remove("b", "sent1");
  await relay.update({ ...human, content: "edited" });
  await relay.remove("a", human.id);
  expect(calls.slice(6)).toMatchObject([
    { method: "PATCH", path: "/webhooks/c/token/messages/sent2" },
    { method: "DELETE", path: "/webhooks/c/token/messages/sent2" },
  ]);
});

test("group delivery downloads once and continues after a failed destination", async () => {
  const { relay, calls } = fixture(
    ["403 denied", "403 denied"],
    ["a", "b", "c"],
  );
  const mock = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("abc"),
  );
  try {
    await relay.forward({
      ...human,
      attachments: [
        {
          id: "2",
          url: "https://cdn.discordapp.com/attachments/1/2/x.txt",
          filename: "x.txt",
          size: 3,
        },
      ],
    });
    expect(mock).toHaveBeenCalledTimes(1);
    expect(calls[2].path).toBe("/webhooks/c/token?wait=true");
    expect(calls[2].formData?.has("files[0]")).toBe(true);
  } finally {
    mock.mockRestore();
  }
});
