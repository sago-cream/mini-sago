import type { ChatbotMessage } from "./worker-contract";

export type MessageContext = {
  requestMessage?: ChatbotMessage;
  messages: ChatbotMessage[];
};

/** Keep the current message and its reply target ahead of nearby history. */
export function messageContextEntries(job: MessageContext) {
  const roots = [
    ...(job.requestMessage ? [job.requestMessage] : []),
    ...job.messages,
  ];
  return roots.flatMap((root, order) =>
    [root, ...(root.referencedMessage ? [root.referencedMessage] : [])].map(
      (message) => ({
        message,
        direct: root === job.requestMessage,
        order,
      }),
    ),
  );
}

export function hasContextAttachments(job: MessageContext) {
  const hasAttachments = (message: ChatbotMessage) =>
    message.attachments.length > 0 ||
    Boolean(message.referencedMessage?.attachments.length);
  return (
    Boolean(job.requestMessage && hasAttachments(job.requestMessage)) ||
    job.messages.some(hasAttachments)
  );
}

/** Model-safe projection: preserve message metadata and media IDs, never CDN credentials. */
export function modelMessage(message: ChatbotMessage): Record<string, unknown> {
  return {
    id: message.id,
    ...(message.channelId ? { channelId: message.channelId } : {}),
    ...(message.role ? { role: message.role } : {}),
    author: message.role === "assistant" ? "self" : message.author,
    ...(message.authorId ? { authorId: message.authorId } : {}),
    ...(message.role !== "assistant" && message.authorAliases?.length
      ? { authorAliases: message.authorAliases }
      : {}),
    timestamp: message.timestamp,
    content: message.content,
    ...(message.attachments.length
      ? {
          attachments: message.attachments.map(
            ({ id: mediaId, filename, contentType }) => ({
              mediaId,
              filename,
              ...(contentType ? { contentType } : {}),
            }),
          ),
        }
      : {}),
    ...(message.reactions?.length ? { reactions: message.reactions } : {}),
    ...(message.channelName ? { channelName: message.channelName } : {}),
    ...(message.jumpUrl ? { jumpUrl: message.jumpUrl } : {}),
    ...(message.referencedMessage
      ? { referencedMessage: modelMessage(message.referencedMessage) }
      : {}),
  };
}
