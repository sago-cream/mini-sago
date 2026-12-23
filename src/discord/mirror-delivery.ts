import type { DiscordRequest } from "./api/request";

export type MirrorHook = { id: string; token: string };

export function createMirrorHook(
  request: DiscordRequest,
  channelId: string,
  name: string,
) {
  return request<MirrorHook & { channel_id?: string; user?: { id?: string } }>(
    `/channels/${channelId}/webhooks`,
    { method: "POST", body: { name } },
  );
}

export function isHumanMirrorMessage(message: {
  author?: { id?: string; bot?: boolean };
  webhook_id?: string;
  type?: number;
}) {
  return (
    !!message.author?.id &&
    !message.author.bot &&
    !message.webhook_id &&
    (message.type === undefined || message.type === 0 || message.type === 19)
  );
}

// Only native channel requests may carry the bot token.
export function sendMirrorCopy(
  request: DiscordRequest,
  target: { channelId: string } | MirrorHook,
  options: {
    method: "POST" | "PATCH" | "DELETE";
    body?: unknown;
    formData?: FormData;
  },
  id?: string,
) {
  const native = "channelId" in target;
  const path = native
    ? `/channels/${target.channelId}/messages` + (id ? "/" + id : "")
    : `/webhooks/${target.id}/${target.token}` +
      (id ? "/messages/" + id : "?wait=true");
  return request<{ id: string }>(path, { ...options, authenticated: native });
}

// Serialize each key. A temporary mirror orders both directions together,
// while subscribed rooms can run independently.
export class MirrorQueue {
  private pending: Array<{
    key: string;
    work: () => Promise<void>;
    resolve: () => void;
  }> = [];
  private active = new Set<string>();
  constructor(
    private readonly concurrency: number,
    private readonly capacity = Infinity,
  ) {}
  enqueue(key: string, work: () => Promise<void>) {
    if (this.pending.length + this.active.size >= this.capacity)
      return undefined;
    return new Promise<void>((resolve) => {
      this.pending.push({ key, work, resolve });
      this.drain();
    });
  }
  private drain() {
    while (this.active.size < this.concurrency) {
      const index = this.pending.findIndex((job) => !this.active.has(job.key));
      if (index < 0) return;
      const job = this.pending.splice(index, 1)[0]!;
      this.active.add(job.key);
      void Promise.resolve()
        .then(job.work)
        .catch(() => console.warn("Mirror delivery failed."))
        .finally(() => {
          this.active.delete(job.key);
          job.resolve();
          this.drain();
        });
    }
  }
}
