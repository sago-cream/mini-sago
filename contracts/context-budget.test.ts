import { expect, test } from "bun:test";
import { prepareMessageContext, budgetMessages } from "./context-budget";
import { toChatbotMessage } from "../src/chatbot/chatbot-context";
import { discordContextFixtures } from "./test-fixtures/discord-context";

test("reports per-message truncation even when every history item fits", () => {
  const message = toChatbotMessage({
    ...discordContextFixtures[0]!.message,
    content: "x".repeat(5000),
    message_snapshots: [],
  });
  const result = budgetMessages([message]);
  expect(result.messages[0]!.content.length).toBe(4000);
  expect(result.omissions).toEqual([
    {
      section: "message_content",
      messageId: message.id,
      omittedItems: 0,
      omittedCharacters: 1000,
      reason: "item_limit",
    },
  ]);
  expect(budgetMessages([message], 2).omissions).toMatchObject([
    { section: "discord_messages", omittedItems: 1, reason: "section_budget" },
  ]);
});

test("reports unavailable replies and capped forwarded snapshots", () => {
  const raw = discordContextFixtures[0]!.message;
  const requestMessage = toChatbotMessage({
    ...raw,
    referenced_message: null,
    message_snapshots: Array.from(
      { length: 11 },
      () => raw.message_snapshots![0]!,
    ),
  });
  const result = prepareMessageContext({
    request: raw.content!,
    requestMessage,
    messages: [],
  });
  expect(result.omissions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        section: "reply_target",
        reason: "unavailable",
        omittedItems: 1,
      }),
      expect.objectContaining({
        section: "forwarded_messages",
        reason: "item_limit",
        omittedItems: 1,
      }),
    ]),
  );
});

test("skips oversized messages without losing older fits or reversing omission metadata", () => {
  const make = (id: string, content: string) => ({
    id,
    author: "Member",
    timestamp: "now",
    content,
    attachments: [],
  });
  const oldest = make("old", "hi");
  const skipped = make("large", "中".repeat(5000));
  const newest = make("new", "🙂");
  const input = [oldest, skipped, newest];
  const result = budgetMessages(input, JSON.stringify([oldest, newest]).length);
  expect(result.messages.map((m) => m.id)).toEqual(["old", "new"]);
  expect(input.map((m) => m.id)).toEqual(["old", "large", "new"]);
  expect(result.omissions).toEqual([
    {
      section: "discord_messages",
      omittedItems: 1,
      omittedCharacters: JSON.stringify(skipped).length,
      reason: "section_budget",
    },
  ]);
  const truncated = budgetMessages([skipped, make("later", "a".repeat(4200))]);
  expect(truncated.messages.map((m) => m.id)).toEqual(["large", "later"]);
  expect(truncated.omissions.map((o) => o.messageId)).toEqual([
    "later",
    "large",
  ]);
});

test("attachment detection matches the direct and single-reply context traversal", async () => {
  const { hasContextAttachments, messageContextEntries } =
    await import("./message-context");
  const empty = {
    id: "a",
    author: "Author",
    timestamp: "now",
    content: "",
    attachments: [],
  };
  const file = {
    ...empty,
    attachments: [
      { id: "id", filename: "test", url: "https://example.org/test", size: 1 },
    ],
  };
  const reply = { ...empty, referencedMessage: file };
  for (const message of [
    empty,
    file,
    reply,
    { ...empty, referencedMessage: reply },
  ]) {
    for (const job of [
      { requestMessage: message, messages: [empty] },
      { messages: [empty, message] },
    ]) {
      expect(hasContextAttachments(job)).toBe(
        messageContextEntries(job).some(
          (entry) => entry.message.attachments.length > 0,
        ),
      );
    }
  }
});
