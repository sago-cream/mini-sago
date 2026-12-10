import type { DiscordRequest } from "../api/request";
import {
  channelPermissions,
  type DiscordPermissionOverwrite,
  type DiscordPermissionRole,
} from "../api/permissions";
import {
  getServiceSubscriptionStore,
  type ServiceDestination,
} from "../service-subscriptions";
import { fxLabEnabled, getFxLabStore } from "./store";
import { getSocialProxyIdentity } from "../social/social-proxy";

const VIEW_CHANNEL = 1n << 10n;
const WEBHOOK_NAME = "MiniSago FX Lab relay";
export const FX_LAB_TOPIC =
  "FX Lab: messages, names and avatars are shared across participating servers.";
export const FX_LAB_NOTICE =
  "**FX Lab • Shared cross-server room**\nThis channel is for a fictional USD paper account. When FX Lab is enabled, human messages, display names and avatars are copied to every opted-in server. Do not share private information here. Attachments, forwarded messages and edits/deletions are not copied; removing the original does not remove copies. No real trading or chat-controlled orders. Use another channel for bot commands.";
const safeMentions = { parse: [] as string[], replied_user: false };
export function isFxLabChannel(guildId?: string, channelId?: string) {
  return Boolean(
    guildId &&
    channelId &&
    getServiceSubscriptionStore()
      .destinations("fx_lab")
      .some((d) => d.guildId === guildId && d.channelId === channelId),
  );
}

export async function verifyPublicChannel(
  request: DiscordRequest,
  destination: ServiceDestination,
) {
  const channel = await request<{
    id: string;
    guild_id?: string;
    type: number;
    nsfw?: boolean;
    topic?: string | null;
    permission_overwrites?: DiscordPermissionOverwrite[];
  }>(`/channels/${destination.channelId}`);
  if (
    channel.id !== destination.channelId ||
    channel.guild_id !== destination.guildId ||
    channel.type !== 0 ||
    channel.nsfw ||
    !Array.isArray(channel.permission_overwrites)
  )
    throw new Error(
      "FX Lab requires a public, non-age-restricted guild text channel.",
    );
  if (!channel.topic?.includes(FX_LAB_TOPIC))
    throw new Error(
      "FX Lab requires this channel topic notice: " + FX_LAB_TOPIC,
    );
  const roles = await request<DiscordPermissionRole[]>(
    `/guilds/${destination.guildId}/roles`,
  );
  const permissions = channelPermissions({
    guildId: destination.guildId,
    botUserId: "",
    memberRoleIds: [],
    roles,
    overwrites: channel.permission_overwrites,
  });
  if (
    !(permissions & VIEW_CHANNEL) ||
    channel.permission_overwrites.some((overwrite) =>
      Boolean(BigInt(overwrite.deny) & VIEW_CHANNEL),
    )
  )
    throw new Error("FX Lab does not relay to or from restricted channels.");
}

export async function announceFxLab(
  request: DiscordRequest,
  destination: ServiceDestination,
) {
  await verifyPublicChannel(request, destination);
  await request(`/channels/${destination.channelId}/messages`, {
    method: "POST",
    body: { content: FX_LAB_NOTICE, allowed_mentions: safeMentions, flags: 4 },
  });
}

export async function prepareFxLabSubscription(
  request: DiscordRequest,
  destination: ServiceDestination,
  destinations: ServiceDestination[],
  acknowledged?: boolean,
) {
  if (acknowledged !== true)
    throw new Error(
      "FX Lab mirrors messages, names and avatars across servers. Explicit owner acknowledgement is required.",
    );
  if (
    destinations.some(
      (d) =>
        d.guildId === destination.guildId &&
        d.channelId !== destination.channelId,
    )
  )
    throw new Error(
      "Unsubscribe the existing FX Lab channel in that server first.",
    );
  if (destinations.some((d) => d.channelId === destination.channelId)) {
    await verifyPublicChannel(request, destination);
    return;
  }
  if (destinations.length >= 10)
    throw new Error("FX Lab supports at most ten servers.");
  await announceFxLab(request, destination);
}

type RelayMessage = Parameters<typeof getSocialProxyIdentity>[0] & {
  id: string;
  channel_id: string;
  timestamp: string;
  content?: string;
  type?: number;
  webhook_id?: string;
  author?: NonNullable<
    Parameters<typeof getSocialProxyIdentity>[0]["author"]
  > & { bot?: boolean };
  attachments?: unknown[];
  sticker_items?: unknown[];
  message_snapshots?: unknown[];
  components?: unknown[];
  poll?: unknown;
};
export function canRelay(message: RelayMessage, now = Date.now()) {
  const age = now - Date.parse(message.timestamp);
  return Boolean(
    message.guild_id &&
    message.author?.id &&
    !message.author.bot &&
    !message.webhook_id &&
    (message.type === undefined || message.type === 0 || message.type === 19) &&
    Number.isFinite(age) &&
    age >= -60_000 &&
    age < 5 * 60_000 &&
    !message.message_snapshots?.length &&
    (message.content?.trim() ||
      message.attachments?.length ||
      message.sticker_items?.length ||
      message.poll),
  );
}
const plain = (text: string) =>
  text
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/[@<>]/g, "")
    .trim();
export function relayPayload(message: RelayMessage, guildName: string) {
  const identity = getSocialProxyIdentity(message);
  const name = plain(identity.username).replace(/discord|clyde/gi, "user");
  const source = plain(guildName)
    .replace(/[\\`*_~\[\]]/g, " ")
    .slice(0, 60);
  const header = `[FX Lab relay • ${source} • server ${message.guild_id}]\n`;
  const omitted =
    message.attachments?.length ||
    message.sticker_items?.length ||
    message.components?.length ||
    message.poll
      ? "\n[Non-text content omitted]"
      : "";
  const content = (message.content ?? "")
    .replace(/<(@[!&]?|#)(\d+)>/g, "[$1$2]")
    .replace(/@(everyone|here)/gi, "＠$1");
  return {
    username: `${name.slice(0, 68) || "Member"} • FX relay`,
    avatar_url: identity.avatarUrl,
    content:
      header +
      content.slice(0, 2000 - header.length - omitted.length) +
      omitted,
    allowed_mentions: safeMentions,
    flags: 4,
  };
}

type Webhook = {
  id: string;
  name?: string;
  token?: string;
  channel_id?: string;
  type?: number;
  user?: { id?: string };
};
const webhookFlights = new Map<string, Promise<Webhook>>();
async function getRelayWebhook(
  request: DiscordRequest,
  channelId: string,
  botId: string,
) {
  let flight = webhookFlights.get(channelId);
  if (!flight) {
    flight = (async () => {
      const hooks = await request<Webhook[]>(`/channels/${channelId}/webhooks`);
      return (
        hooks.find(
          (hook) =>
            hook.type === 1 &&
            hook.channel_id === channelId &&
            hook.name === WEBHOOK_NAME &&
            hook.user?.id === botId &&
            hook.token,
        ) ??
        (await request<Webhook>(`/channels/${channelId}/webhooks`, {
          method: "POST",
          body: { name: WEBHOOK_NAME },
        }))
      );
    })();
    webhookFlights.set(channelId, flight);
    void flight
      .finally(() => webhookFlights.delete(channelId))
      .catch(() => undefined);
  }
  const hook = await flight;
  if (!hook.token || hook.channel_id !== channelId || hook.user?.id !== botId)
    throw new Error("Invalid FX Lab webhook.");
  return hook;
}

// Preserve source-channel order while bounding memory and REST concurrency.
export class FxRelayQueue {
  private pending: Array<{ channelId: string; work: () => Promise<void> }> = [];
  private active = new Set<string>();
  constructor(
    private readonly concurrency = 4,
    private readonly capacity = 64,
  ) {}
  enqueue(channelId: string, work: () => Promise<void>) {
    if (this.pending.length + this.active.size >= this.capacity) return false;
    this.pending.push({ channelId, work });
    this.drain();
    return true;
  }
  private drain() {
    while (this.active.size < this.concurrency) {
      const index = this.pending.findIndex(
        (job) => !this.active.has(job.channelId),
      );
      if (index < 0) return;
      const job = this.pending.splice(index, 1)[0]!;
      this.active.add(job.channelId);
      void Promise.resolve()
        .then(job.work)
        .catch(() => console.warn("FX Lab relay failed."))
        .finally(() => {
          this.active.delete(job.channelId);
          this.drain();
        });
    }
  }
}
const relayQueue = new FxRelayQueue();

export function queueFxLabMessage(
  message: RelayMessage,
  request: DiscordRequest,
  botId?: string,
) {
  if (
    !fxLabEnabled() ||
    !botId ||
    !canRelay(message) ||
    message.author?.id === botId ||
    !isFxLabChannel(message.guild_id, message.channel_id)
  )
    return;
  if (
    !relayQueue.enqueue(message.channel_id, () =>
      relayFxLabMessage(message, request, botId),
    )
  )
    console.warn("FX Lab relay queue full; message skipped.");
}

type RelayDependencies = {
  enabled: () => boolean;
  destinations: () => ServiceDestination[];
  store: typeof getFxLabStore;
  now: () => number;
};
const relayDependencies: RelayDependencies = {
  enabled: fxLabEnabled,
  destinations: () => getServiceSubscriptionStore().destinations("fx_lab"),
  store: getFxLabStore,
  now: Date.now,
};
export async function relayFxLabMessage(
  message: RelayMessage,
  request: DiscordRequest,
  botId?: string,
  deps = relayDependencies,
) {
  const subscribed = (guildId?: string, channelId?: string) =>
    deps
      .destinations()
      .some((d) => d.guildId === guildId && d.channelId === channelId);
  if (
    !deps.enabled() ||
    !botId ||
    !canRelay(message, deps.now()) ||
    message.author?.id === botId ||
    !subscribed(message.guild_id, message.channel_id)
  )
    return;
  try {
    const store = deps.store();
    const source = {
      guildId: message.guild_id!,
      channelId: message.channel_id,
    };
    await verifyPublicChannel(request, source);
    const guild = await request<{ id: string; name: string }>(
      `/guilds/${source.guildId}`,
    );
    if (guild.id !== source.guildId) return;
    const destinations = deps
      .destinations()
      .filter((d) => d.guildId !== source.guildId);
    const payload = relayPayload(message, guild.name);
    for (const destination of destinations) {
      const key = `relay:${message.id}:${destination.channelId}`;
      let claimed = false;
      try {
        if (store.hasDelivery(key)) continue;
        await verifyPublicChannel(request, destination);
        if (
          !deps.enabled() ||
          !subscribed(source.guildId, source.channelId) ||
          !subscribed(destination.guildId, destination.channelId)
        )
          continue;
        if (!store.claimDelivery(key, deps.now())) continue;
        claimed = true;
        const hook = await getRelayWebhook(
          request,
          destination.channelId,
          botId,
        );
        await Promise.all([
          verifyPublicChannel(request, source),
          verifyPublicChannel(request, destination),
        ]);
        if (
          !deps.enabled() ||
          !subscribed(source.guildId, source.channelId) ||
          !subscribed(destination.guildId, destination.channelId)
        ) {
          store.finishDelivery(key, false);
          continue;
        }
        await request(`/webhooks/${hook.id}/${hook.token}?wait=true`, {
          method: "POST",
          authenticated: false,
          body: payload,
        });
        store.finishDelivery(key, true);
      } catch {
        // Never log the webhook token, content, or Discord response body.
        if (claimed) store.finishDelivery(key, false);
        console.warn(
          `FX Lab relay failed for channel ${destination.channelId}.`,
        );
      }
    }
  } catch {
    console.warn("FX Lab relay source verification failed.");
  }
}
