import type { DiscordRequest } from "../api/request";
import {
  getServiceSubscriptionStore,
  type ManagedServiceId,
  type ServiceDestination,
  type ServiceSubscriptionStore,
} from "../service-subscriptions";

export async function sendSubscriptionMessage(
  discordRequest: DiscordRequest,
  service: ManagedServiceId,
  { channelId, guildId }: ServiceDestination,
  payload: Record<string, unknown>,
  store: Pick<
    ServiceSubscriptionStore,
    "enabled" | "destinations"
  > = getServiceSubscriptionStore(),
) {
  const channel = await discordRequest<{ guild_id?: string }>(
    `/channels/${channelId}`,
  );
  if (channel?.guild_id !== guildId)
    throw new Error(
      `${service} channel ${channelId} does not belong to guild ${guildId}.`,
    );
  const body = () => {
    if (
      !store.enabled(service) ||
      !store
        .destinations(service)
        .some((d) => d.channelId === channelId && d.guildId === guildId)
    )
      throw new Error("Service destination is no longer active.");
    return payload;
  };
  await discordRequest(`/channels/${channelId}/messages`, {
    method: "POST",
    body: body(),
    retryJsonBody: body,
  });
}
