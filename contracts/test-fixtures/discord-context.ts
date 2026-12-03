import type { DiscordMessage } from "../../src/chatbot/chatbot-context";

const base: DiscordMessage = {
  id: "context-request",
  channel_id: "discord-thread",
  guild_id: "guild",
  author: { id: "owner", username: "Owner" },
  timestamp: "2026-10-17T00:00:00Z",
  content: "Use this context",
};

const forwardedText = "forwarded requirement marker";
const previewUrl = "https://example.com/forwarded-preview";
const embedField = "embed field marker";
const snapshot = {
  message: {
    timestamp: base.timestamp,
    content: forwardedText,
    embeds: [
      { url: previewUrl, fields: [{ name: "Details", value: embedField }] },
    ],
    sticker_items: [{ name: "sticker marker" }],
  },
};
const markers = [forwardedText, previewUrl, embedField, "sticker marker"];

/** Raw Discord input and independent expectations shared by delivery contract tests. */
export const discordContextFixtures = [
  {
    name: "forward with text",
    message: { ...base, message_snapshots: [snapshot] },
    markers: [base.content!, ...markers],
  },
  {
    name: "forward without text",
    message: {
      ...base,
      content: "",
      message_snapshots: [
        { message: { ...snapshot.message, content: undefined } },
      ],
    },
    markers: markers.slice(1),
  },
  {
    name: "reply to forward",
    message: {
      ...base,
      referenced_message: {
        ...base,
        id: "referenced-forward",
        content: "",
        message_snapshots: [snapshot],
      },
    },
    markers: [base.content!, ...markers],
  },
  {
    name: "unavailable reply",
    message: { ...base, referenced_message: null },
    markers: [base.content!, "reply_target", "unavailable"],
  },
] satisfies Array<{ name: string; message: DiscordMessage; markers: string[] }>;

export const contextFiles = [
  {
    id: "forward-image",
    filename: "context-image.png",
    content_type: "image/png",
    size: 3,
    url: "https://cdn.discordapp.com/context-image.png",
  },
  {
    id: "forward-document",
    filename: "context-document.txt",
    content_type: "text/plain",
    size: 23,
    url: "https://cdn.discordapp.com/context-document.txt",
  },
];
export const forwardedFilesFixture: DiscordMessage = {
  ...base,
  content: "",
  message_snapshots: [
    { message: { timestamp: base.timestamp, attachments: contextFiles } },
  ],
};
