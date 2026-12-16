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
