import type { DiscordRequest } from "../discord/api/request";
import { getSocialProxyIdentity } from "../discord/social/social-proxy";
import type { SavedDeveloperThread } from "./developer-thread-store";

const webhookName = "MiniSago T3";
type Webhook = {
  id: string;
  name: string;
  token?: string;
  user?: { id: string };
};
type Member = {
  nick?: string | null;
  avatar?: string | null;
  user: {
    id: string;
    username: string;
    global_name?: string | null;
    avatar?: string | null;
    discriminator?: string;
  };
};

async function mirrorWebhook(
  task: SavedDeveloperThread,
  discord: DiscordRequest,
) {
  const thread = await discord<{ parent_id?: string; guild_id: string }>(
    `/channels/${task.threadId}`,
  );
  if (!thread.parent_id || thread.guild_id !== task.guildId) return;
  const path = `/channels/${thread.parent_id}/webhooks`;
  const bot = await discord<{ id: string }>("/users/@me");
  const hooks = await discord<Webhook[]>(path);
  const hook =
    hooks.find(
      (h) => h.name === webhookName && h.user?.id === bot.id && h.token,
    ) ??
    (await discord<Webhook>(path, {
      method: "POST",
      body: { name: webhookName },
    }));
  if (hook.token)
    return `/webhooks/${hook.id}/${hook.token}?wait=true&thread_id=${task.threadId}`;
}

// Resolve once per completed T3 message. Never persist a webhook token in relay state.
export async function userMirror(
  task: SavedDeveloperThread,
  discord: DiscordRequest,
) {
  const member = await discord<Member>(
    `/guilds/${task.guildId}/members/${task.requesterUserId}`,
  ).catch(() => undefined);
  const identity =
    member?.user?.id === task.requesterUserId
      ? getSocialProxyIdentity({
          guild_id: task.guildId,
          author: member.user,
          member,
        })
      : undefined;
  const path = identity
    ? await mirrorWebhook(task, discord).catch(() => undefined)
    : undefined;
  return async (content: string, nonce: string) => {
    const allowed_mentions = { parse: [] };
    if (path && identity) {
      try {
        return await discord<{ id: string }>(path, {
          method: "POST",
          authenticated: false,
          body: {
            content,
            username: identity.username,
            avatar_url: identity.avatarUrl,
            allowed_mentions,
          },
        });
      } catch (error) {
        // Only fall back after a definite rejection, never after an uncertain send.
        if (!(error instanceof Error && /^40[0134]\b/u.test(error.message)))
          throw new Error("T3 user mirror delivery failed.");
      }
    }
    return discord<{ id: string }>(`/channels/${task.threadId}/messages`, {
      method: "POST",
      body: {
        allowed_mentions,
        nonce,
        enforce_nonce: true,
        ...(identity
          ? {
              embeds: [
                {
                  author: {
                    name: identity.username,
                    icon_url: identity.avatarUrl,
                  },
                  description: content,
                  footer: { text: "T3" },
                },
              ],
            }
          : { content: `**T3 · <@${task.requesterUserId}>**\n${content}` }),
      },
    });
  };
}
