import type { ChatbotMessage } from "../../contracts/worker-contract";

// Only the most recent successful ephemeral exchange is available for follow-ups.
export class PrivateContext {
  private entries = new Map<
    string,
    { expires: number; messages: ChatbotMessage[] }
  >();
  constructor(private now = Date.now) {}
  read(channel: string, user: string) {
    const entry = this.entries.get(JSON.stringify([channel, user]));
    return entry && entry.expires > this.now() ? entry.messages : [];
  }
  remember(
    channel: string,
    user: string,
    question: ChatbotMessage,
    answer: string,
  ) {
    const now = this.now();
    const key = JSON.stringify([channel, user]);
    for (const [id, value] of this.entries)
      if (value.expires <= now) this.entries.delete(id);
    this.entries.delete(key);
    if (this.entries.size >= 256)
      this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, {
      expires: now + 90_000,
      messages: [
        {
          id: question.id,
          role: "user",
          author: question.author,
          authorId: user,
          content: question.content.slice(0, 4000),
          timestamp: question.timestamp,
          attachments: [],
        },
        {
          id: "private-" + question.id,
          role: "assistant",
          author: "MiniSago",
          content: answer.slice(0, 4000),
          timestamp: new Date(now).toISOString(),
          attachments: [],
        },
      ],
    });
  }
}

export const privateContext = new PrivateContext();
