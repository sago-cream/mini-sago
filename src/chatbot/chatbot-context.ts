import type { ContextOmission } from "../../contracts/context-budget";
import { CHATBOT_CONTEXT_LIMITS } from "./context-limits";
import type {
  ChatbotAttachment,
  ChatbotMessage,
} from "../../contracts/worker-contract";
import type { DiscordRequest } from "../discord/api/request";

export type { DiscordRequest } from "../discord/api/request";
import { getDiscordAvatarUrl } from "../discord/social/social-proxy";

type DiscordAttachment = {
  id: string;
  filename: string;
  content_type?: string;
  size: number;
  url: string;
};

export type DiscordMessage = {
  id: string;
  channel_id: string;
  guild_id?: string;
  content?: string;
  timestamp: string;
  webhook_id?: string;
  author?: {
    id?: string;
    username?: string;
    global_name?: string | null;
    bot?: boolean;
  };
  mentions?: Array<{
    id?: string;
  }>;
  member?: {
    nick?: string | null;
    roles?: string[];
  };
  attachments?: DiscordAttachment[];
  embeds?: Array<{
    title?: string;
    description?: string;
    url?: string;
    author?: { name?: string; url?: string };
    footer?: { text?: string };
    fields?: Array<{ name?: string; value?: string }>;
    image?: { url?: string };
    thumbnail?: { url?: string };
    video?: { url?: string };
  }>;
  sticker_items?: Array<{ name?: string }>;
  reactions?: Array<{
    count: number;
    count_details?: { normal: number; burst: number };
    me?: boolean;
    emoji: {
      id?: string | null;
      name?: string | null;
      animated?: boolean;
    };
  }>;
  message_snapshots?: Array<{
    message: Pick<
      DiscordMessage,
      "content" | "timestamp" | "attachments" | "embeds" | "sticker_items"
    >;
  }>;
  referenced_message?: DiscordMessage | null;
};

export type DiscordGuildMember = {
  nick?: string | null;
  avatar?: string | null;
  user?: {
    id?: string;
    username?: string;
    global_name?: string | null;
    avatar?: string | null;
    discriminator?: string;
    bot?: boolean;
  };
};

type DiscordChannel = {
  id: string;
  name?: string;
  type?: number;
  permission_overwrites?: Array<{
    id: string;
    type: number;
    allow: string;
    deny: string;
  }>;
};

type DiscordRole = {
  id: string;
  permissions: string;
};

type DiscordMessageSearchResponse = {
  code?: number;
  retry_after?: number;
  messages?: DiscordMessage[][];
};

type SearchHas =
  | "image"
  | "sound"
  | "video"
  | "file"
  | "sticker"
  | "embed"
  | "link"
  | "poll"
  | "snapshot";
type SearchEmbedType = "image" | "video" | "gif" | "sound" | "article";

export type DiscordSearchQuery = {
  author?: string;
  mentions?: string;
  content?: string;
  has?: SearchHas[];
  embedType?: SearchEmbedType;
  linkHostname?: string;
  attachmentExtension?: string;
  sortBy?: "relevance" | "timestamp";
  sortOrder?: "asc" | "desc";
};

function authorAliases(message: DiscordMessage) {
  return [
    message.member?.nick,
    message.author?.global_name,
    message.author?.username,
  ].filter(
    (name, index, names): name is string =>
      Boolean(name) &&
      names.findIndex(
        (candidate) =>
          candidate?.toLocaleLowerCase() === name?.toLocaleLowerCase(),
      ) === index,
  );
}

function authorName(message: DiscordMessage) {
  return authorAliases(message)[0] || message.author?.id || "Unknown user";
}

function attachment(attachment: DiscordAttachment): ChatbotAttachment {
  return {
    id: attachment.id,
    filename: attachment.filename,
    contentType: attachment.content_type,
    size: attachment.size,
    url: attachment.url,
  };
}

function plainMessageContent(
  message: Pick<DiscordMessage, "content" | "embeds" | "sticker_items">,
) {
  const parts = [message.content?.trim() ?? ""];

  for (const embed of message.embeds ?? []) {
    parts.push(
      [
        embed.author?.name,
        embed.author?.url,
        embed.title,
        embed.description,
        embed.url,
        ...(embed.fields ?? []).flatMap((field) => [field.name, field.value]),
        embed.footer?.text,
        ...[embed.image?.url, embed.thumbnail?.url, embed.video?.url]
          .filter(Boolean)
          .map((url) => `[Embed media URL: ${url}]`),
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  for (const sticker of message.sticker_items ?? []) {
    if (sticker.name) {
      parts.push(`[Sticker: ${sticker.name}]`);
    }
  }

  return parts.filter(Boolean).join("\n");
}

const MAX_FORWARDED_SNAPSHOTS = 10;

function messageContent(message: DiscordMessage) {
  return [
    plainMessageContent(message),
    ...(message.message_snapshots ?? [])
      .slice(0, MAX_FORWARDED_SNAPSHOTS)
      .map(
        ({ message: snapshot }) =>
          `[Forwarded message]\n${plainMessageContent(snapshot)}`,
      ),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function discordMessageAttachments(message: DiscordMessage) {
  const items = [
    ...(message.attachments ?? []),
    ...(message.message_snapshots ?? [])
      .slice(0, MAX_FORWARDED_SNAPSHOTS)
      .flatMap((snapshot) => snapshot.message.attachments ?? []),
  ];
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

function messageReactions(message: DiscordMessage) {
  return (message.reactions ?? []).flatMap((reaction) => {
    const name = reaction.emoji.name;
    if (!name) return [];

    return [
      {
        emoji: reaction.emoji.id
          ? `<${reaction.emoji.animated ? "a" : ""}:${name}:${reaction.emoji.id}>`
          : name,
        count: reaction.count,
        ...(reaction.me ? { me: true } : {}),
      },
    ];
  });
}

function contextMessage(
  message: DiscordMessage,
  botUserId?: string,
): Omit<ChatbotMessage, "referencedMessage"> {
  const aliases = message.webhook_id ? [] : authorAliases(message);
  const contextOmissions: ContextOmission[] = [];
  const omittedSnapshots =
    (message.message_snapshots?.length ?? 0) - MAX_FORWARDED_SNAPSHOTS;
  if (omittedSnapshots > 0)
    contextOmissions.push({
      section: "forwarded_messages",
      messageId: message.id,
      omittedItems: omittedSnapshots,
      omittedCharacters: 0,
      reason: "item_limit",
    });
  if (message.referenced_message === null)
    contextOmissions.push({
      section: "reply_target",
      messageId: message.id,
      omittedItems: 1,
      omittedCharacters: 0,
      reason: "unavailable",
    });

  return {
    id: message.id,
    channelId: message.channel_id,
    role:
      !message.webhook_id && message.author?.id === botUserId
        ? "assistant"
        : "user",
    ...(!message.webhook_id && message.author?.id
      ? { authorId: message.author.id }
      : {}),
    author: message.webhook_id
      ? `${authorName(message)} (webhook)`
      : authorName(message),
    ...(aliases.length > 1 ? { authorAliases: aliases } : {}),
    timestamp: message.timestamp,
    content: messageContent(message),
    ...(contextOmissions.length ? { contextOmissions } : {}),
    attachments: discordMessageAttachments(message).map(attachment),
    ...(message.reactions?.length
      ? { reactions: messageReactions(message) }
      : {}),
  };
}

export function toChatbotMessage(
  message: DiscordMessage,
  botUserId?: string,
): ChatbotMessage {
  return {
    ...contextMessage(message, botUserId),
    referencedMessage: message.referenced_message
      ? contextMessage(message.referenced_message, botUserId)
      : undefined,
  };
}

export function isConversationContextMessage(
  message: DiscordMessage,
  requestMessageId: string,
  botUserId: string,
) {
  return message.id !== requestMessageId;
}

export function isHumanContextMessage(
  message: DiscordMessage,
  requestMessageId: string,
) {
  return (
    message.id !== requestMessageId &&
    !message.webhook_id &&
    !message.author?.bot
  );
}

const SELF_AUTHOR_PATTERN = /^(?:self|i|me|myself|我|自己)$/iu;
const USER_MENTION_PATTERN = /^<@!?(\d+)>$/u;

export function memberNames(member: DiscordGuildMember) {
  return [member.nick, member.user?.global_name, member.user?.username].filter(
    (name, index, names): name is string =>
      Boolean(name) &&
      names.findIndex(
        (candidate) =>
          candidate?.toLocaleLowerCase() === name?.toLocaleLowerCase(),
      ) === index,
  );
}

async function resolveGuildMember({
  guildId,
  memberQuery,
  discordRequest,
  channelMembers,
}: {
  guildId: string;
  memberQuery: string;
  discordRequest: DiscordRequest;
  channelMembers?: () => Promise<DiscordGuildMember[]>;
}) {
  const mentionedUserId =
    memberQuery.match(USER_MENTION_PATTERN)?.[1] ??
    (/^\d{17,20}$/u.test(memberQuery) ? memberQuery : undefined);
  if (mentionedUserId) {
    try {
      const member = await discordRequest<DiscordGuildMember>(
        `/guilds/${guildId}/members/${mentionedUserId}`,
      );
      return member.user?.id === mentionedUserId ? member : undefined;
    } catch (error) {
      if (error instanceof Error && /^404\b/u.test(error.message))
        return undefined;
      throw error;
    }
  }

  const query = new URLSearchParams({
    query: memberQuery,
    limit: String(CHATBOT_CONTEXT_LIMITS.memberSearchResults),
  });
  const members = await discordRequest<DiscordGuildMember[]>(
    `/guilds/${guildId}/members/search?${query}`,
  );
  if (members.length >= CHATBOT_CONTEXT_LIMITS.memberSearchResults)
    return undefined;
  const normalizedQuery = normalizeMemberName(memberQuery);
  const exactMatches = members.filter((member) =>
    memberNames(member).some(
      (name) => normalizeMemberName(name) === normalizedQuery,
    ),
  );
  if (exactMatches.length > 1) return undefined;
  if (exactMatches.length === 1) return exactMatches[0];
  if (!channelMembers) return members.length === 1 ? members[0] : undefined;

  const candidates = new Map<string, DiscordGuildMember>();
  for (const member of [...members, ...(await channelMembers())]) {
    if (member.user?.id) candidates.set(member.user.id, member);
  }
  const matches = [...candidates.values()].filter((member) =>
    memberNames(member).some(
      (name) =>
        normalizeMemberName(name) === normalizedQuery ||
        (!member.user?.bot &&
          normalizeMemberName(name)
            .split(/[\s_＿\-—|｜:：/／()（）\[\]【】・·]+/u)
            .includes(normalizedQuery)),
    ),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function normalizeMemberName(value: string) {
  return value.normalize("NFKC").trim().toLocaleLowerCase();
}

export type GuildMemberResolver = (
  query: string,
) => Promise<DiscordGuildMember | undefined>;

// REST message history does not include server nicknames. Discover accounts in
// the host-bound channel, then verify their current guild member records.
export function createGuildMemberResolver({
  guildId,
  channelId,
  requestMessageId,
  discordRequest,
}: {
  guildId: string;
  channelId?: string;
  requestMessageId?: string;
  discordRequest: DiscordRequest;
}): GuildMemberResolver {
  const lookups = new Map<string, Promise<DiscordGuildMember | undefined>>();
  let channelMembers: Promise<DiscordGuildMember[]> | undefined;
  const loadChannelMembers = async () => {
    if (!channelId) return [];
    const ids = new Set<string>();
    let before = requestMessageId;
    let complete = false;
    for (
      let page = 0;
      page < CHATBOT_CONTEXT_LIMITS.memberContextPages;
      page += 1
    ) {
      const params = new URLSearchParams({
        limit: "100",
        ...(before ? { before } : {}),
      });
      const messages = await discordRequest<DiscordMessage[]>(
        `/channels/${channelId}/messages?${params}`,
      );
      for (const message of messages) {
        if (
          !message.webhook_id &&
          /^\d{17,20}$/u.test(message.author?.id ?? "")
        )
          ids.add(message.author!.id!);
        for (const mention of message.mentions ?? [])
          if (/^\d{17,20}$/u.test(mention.id ?? "")) ids.add(mention.id!);
      }
      if (messages.length < 100) {
        complete = true;
        break;
      }
      const oldest = messages.at(-1)?.id;
      if (!oldest || oldest === before) break;
      before = oldest;
    }
    // A clipped candidate set cannot establish an unambiguous name match.
    if (!complete || ids.size > CHATBOT_CONTEXT_LIMITS.memberContextAccounts)
      return [];
    const members: DiscordGuildMember[] = [];
    const accounts = [...ids];
    for (let offset = 0; offset < accounts.length; offset += 5) {
      const batch = await Promise.all(
        accounts.slice(offset, offset + 5).map(resolve),
      );
      members.push(
        ...batch.filter(
          (member): member is DiscordGuildMember => member !== undefined,
        ),
      );
    }
    return members;
  };
  const resolve: GuildMemberResolver = (query) => {
    const key = normalizeMemberName(query);
    let pending = lookups.get(key);
    if (!pending) {
      pending = resolveGuildMember({
        guildId,
        memberQuery: query.trim(),
        discordRequest,
        ...(channelId
          ? {
              channelMembers: () =>
                (channelMembers ??= loadChannelMembers().catch(() => [])),
            }
          : {}),
      });
      lookups.set(key, pending);
    }
    return pending;
  };
  return resolve;
}

export async function lookupGuildMembers({
  guildId,
  queries,
  discordRequest,
  resolveMember = createGuildMemberResolver({ guildId, discordRequest }),
}: {
  guildId: string;
  queries: string[];
  discordRequest: DiscordRequest;
  resolveMember?: GuildMemberResolver;
}) {
  const results = [];
  for (const query of queries) {
    const member = await resolveMember(query);
    if (!member?.user?.id) continue;
    const names = memberNames(member);
    if (names.length === 0) continue;
    results.push({
      query,
      id: member.user.id,
      mention: `<@${member.user.id}>`,
      names,
      avatarUrl: getDiscordAvatarUrl(
        { guild_id: guildId, author: member.user, member },
        4096,
      ),
    });
  }
  return results;
}

const ADMINISTRATOR = 1n << 3n;
const VIEW_CHANNEL = 1n << 10n;
const READ_MESSAGE_HISTORY = 1n << 16n;
const SEARCHABLE_CHANNEL_TYPES = new Set([0, 5, 15, 16]);

function hasChannelPermissions({
  required,
  guildId,
  userId,
  roleIds,
  roles,
  channel,
}: {
  required: bigint;
  guildId: string;
  userId: string;
  roleIds: string[];
  roles: DiscordRole[];
  channel: DiscordChannel;
}) {
  const memberRoleIds = new Set([guildId, ...roleIds]);
  let permissions = roles.reduce(
    (value, role) =>
      memberRoleIds.has(role.id) ? value | BigInt(role.permissions) : value,
    0n,
  );

  if ((permissions & ADMINISTRATOR) === ADMINISTRATOR) return true;

  const overwrites = channel.permission_overwrites ?? [];
  const applyOverwrite = (deny: bigint, allow: bigint) => {
    permissions = (permissions & ~deny) | allow;
  };
  const everyone = overwrites.find(
    (overwrite) => overwrite.type === 0 && overwrite.id === guildId,
  );
  if (everyone) applyOverwrite(BigInt(everyone.deny), BigInt(everyone.allow));

  let roleDeny = 0n;
  let roleAllow = 0n;
  for (const overwrite of overwrites) {
    if (overwrite.type === 0 && roleIds.includes(overwrite.id)) {
      roleDeny |= BigInt(overwrite.deny);
      roleAllow |= BigInt(overwrite.allow);
    }
  }
  applyOverwrite(roleDeny, roleAllow);

  const member = overwrites.find(
    (overwrite) => overwrite.type === 1 && overwrite.id === userId,
  );
  if (member) applyOverwrite(BigInt(member.deny), BigInt(member.allow));

  return (permissions & required) === required;
}
export function canMemberSearchChannel(
  input: Omit<Parameters<typeof hasChannelPermissions>[0], "required">,
) {
  return hasChannelPermissions({
    ...input,
    required: VIEW_CHANNEL | READ_MESSAGE_HISTORY,
  });
}
export async function canManageMessages(
  message: DiscordMessage,
  request: DiscordRequest,
) {
  const guildId = message.guild_id,
    userId = message.author?.id,
    roleIds = message.member?.roles;
  if (!guildId || !userId || !roleIds) return false;
  try {
    const [guild, roles, channel] = await Promise.all([
      request<{ owner_id: string }>(`/guilds/${guildId}`),
      request<DiscordRole[]>(`/guilds/${guildId}/roles`),
      request<DiscordChannel & { parent_id?: string }>(
        `/channels/${message.channel_id}`,
      ),
    ]);
    if (guild.owner_id === userId) return true;
    const target =
      [10, 11, 12].includes(channel.type ?? 0) && channel.parent_id
        ? await request<DiscordChannel>(`/channels/${channel.parent_id}`)
        : channel;
    return hasChannelPermissions({
      guildId,
      userId,
      roleIds,
      roles,
      channel: target,
      required: VIEW_CHANNEL | (1n << 13n),
    });
  } catch {
    return false;
  }
}

async function requesterSearchChannels({
  guildId,
  requesterUserId,
  requesterRoleIds,
  currentChannelId,
  discordRequest,
}: {
  guildId: string;
  requesterUserId: string;
  requesterRoleIds?: string[];
  currentChannelId: string;
  discordRequest: DiscordRequest;
}) {
  if (!requesterRoleIds) {
    return { ids: [currentChannelId], names: new Map<string, string>() };
  }

  try {
    const [roles, channels] = await Promise.all([
      discordRequest<DiscordRole[]>(`/guilds/${guildId}/roles`),
      discordRequest<DiscordChannel[]>(`/guilds/${guildId}/channels`),
    ]);
    const visible = channels.filter(
      (channel) =>
        SEARCHABLE_CHANNEL_TYPES.has(channel.type ?? -1) &&
        canMemberSearchChannel({
          guildId,
          userId: requesterUserId,
          roleIds: requesterRoleIds,
          roles,
          channel,
        }),
    );
    const ids = [currentChannelId, ...visible.map((channel) => channel.id)]
      .filter((id, index, values) => values.indexOf(id) === index)
      .slice(0, CHATBOT_CONTEXT_LIMITS.maximumSearchChannels);
    const names = new Map(
      visible.flatMap((channel) =>
        channel.name ? [[channel.id, channel.name] as const] : [],
      ),
    );
    return { ids, names };
  } catch {
    return { ids: [currentChannelId], names: new Map<string, string>() };
  }
}

function toSearchResult(
  message: DiscordMessage,
  guildId: string,
  channelNames: Map<string, string>,
): ChatbotMessage {
  return {
    ...toChatbotMessage(message),
    channelId: message.channel_id,
    channelName: channelNames.get(message.channel_id),
    jumpUrl: `https://discord.com/channels/${guildId}/${message.channel_id}/${message.id}`,
  };
}

export async function searchGuildMessages({
  guildId,
  requesterUserId,
  requesterRoleIds,
  currentChannelId,
  requestMessageId,
  queries,
  knownMembers = [],
  discordRequest,
  resolveMember = createGuildMemberResolver({
    guildId,
    channelId: currentChannelId,
    requestMessageId,
    discordRequest,
  }),
}: {
  guildId: string;
  requesterUserId: string;
  requesterRoleIds?: string[];
  currentChannelId: string;
  requestMessageId: string;
  queries: DiscordSearchQuery[];
  knownMembers?: DiscordGuildMember[];
  discordRequest: DiscordRequest;
  resolveMember?: GuildMemberResolver;
}) {
  const searchableChannels = await requesterSearchChannels({
    guildId,
    requesterUserId,
    requesterRoleIds,
    currentChannelId,
    discordRequest,
  });
  const memberIds = new Map<string, string | undefined>();
  for (const member of knownMembers) {
    for (const name of memberNames(member)) {
      const key = normalizeMemberName(name);
      memberIds.set(
        key,
        memberIds.has(key) && memberIds.get(key) !== member.user?.id
          ? undefined
          : member.user?.id,
      );
    }
  }
  const matches = new Map<string, DiscordMessage>();

  for (const search of queries.slice(
    0,
    CHATBOT_CONTEXT_LIMITS.maximumSearchQueries,
  )) {
    const resolveMemberId = async (memberQuery: string) => {
      const normalizedMember = normalizeMemberName(memberQuery);
      let memberId = SELF_AUTHOR_PATTERN.test(memberQuery)
        ? requesterUserId
        : memberIds.get(normalizedMember);
      if (!memberId && !memberIds.has(normalizedMember)) {
        const member = await resolveMember(memberQuery);
        memberId = member?.user?.id;
        memberIds.set(normalizedMember, memberId);
      }
      return memberId;
    };
    const authorId = search.author
      ? await resolveMemberId(search.author)
      : undefined;
    const mentionedId = search.mentions
      ? await resolveMemberId(search.mentions)
      : undefined;
    if ((search.author && !authorId) || (search.mentions && !mentionedId)) {
      continue;
    }

    const query = new URLSearchParams({
      limit: String(CHATBOT_CONTEXT_LIMITS.searchResultsPerQuery),
      sort_by: search.sortBy ?? (search.content ? "relevance" : "timestamp"),
      sort_order: search.sortOrder ?? "desc",
    });
    if (authorId) query.append("author_id", authorId);
    if (mentionedId) query.append("mentions", mentionedId);
    if (search.content) query.set("content", search.content);
    for (const has of search.has ?? []) query.append("has", has);
    if (search.embedType) query.append("embed_type", search.embedType);
    if (search.linkHostname) query.append("link_hostname", search.linkHostname);
    if (search.attachmentExtension)
      query.append("attachment_extension", search.attachmentExtension);
    for (const channelId of searchableChannels.ids) {
      query.append("channel_id", channelId);
    }

    for (
      let attempt = 0;
      attempt < CHATBOT_CONTEXT_LIMITS.searchRetryAttempts;
      attempt += 1
    ) {
      const response = await discordRequest<DiscordMessageSearchResponse>(
        `/guilds/${guildId}/messages/search?${query}`,
      );

      if (response.messages) {
        for (const message of response.messages.flat()) {
          if (
            message.id === requestMessageId ||
            (message.author?.bot && !message.webhook_id)
          ) {
            continue;
          }
          if (matches.has(message.id)) continue;
          if (matches.size >= CHATBOT_CONTEXT_LIMITS.maximumSearchResults)
            continue;
          matches.set(message.id, message);
        }
        break;
      }

      if (
        response.code !== 110000 ||
        attempt === CHATBOT_CONTEXT_LIMITS.searchRetryAttempts - 1
      )
        break;
      await Bun.sleep(Math.max(response.retry_after ?? 1, 1) * 1_000);
    }

    if (matches.size >= CHATBOT_CONTEXT_LIMITS.maximumSearchResults) break;
  }

  if (matches.size === 0) return [];

  return [...matches.values()].map((message) =>
    toSearchResult(message, guildId, searchableChannels.names),
  );
}

export async function getNearbyHumanMessages({
  channelId,
  requestMessageId,
  botUserId,
  discordRequest,
}: {
  channelId: string;
  requestMessageId: string;
  botUserId: string;
  discordRequest: DiscordRequest;
}) {
  const query = new URLSearchParams({
    around: requestMessageId,
    limit: String(CHATBOT_CONTEXT_LIMITS.nearbyFetchMessages),
  });
  const messages = await discordRequest<DiscordMessage[]>(
    `/channels/${channelId}/messages?${query}`,
  );

  return messages
    .filter((message) =>
      isConversationContextMessage(message, requestMessageId, botUserId),
    )
    .slice(0, CHATBOT_CONTEXT_LIMITS.nearbyMessages)
    .map((message) => toChatbotMessage(message, botUserId))
    .reverse();
}

export async function getRecentHumanMessages({
  channelId,
  requestMessageId,
  botUserId,
  discordRequest,
  messageLimit = CHATBOT_CONTEXT_LIMITS.maximumHistoryMessages,
  now = new Date(),
}: {
  channelId: string;
  requestMessageId: string;
  botUserId: string;
  discordRequest: DiscordRequest;
  messageLimit?: number;
  now?: Date;
}) {
  const cutoff = new Date(
    now.getTime() - CHATBOT_CONTEXT_LIMITS.historyWindowMs,
  );
  const messages: ChatbotMessage[] = [];
  let before: string | undefined;

  for (;;) {
    const query = new URLSearchParams({
      limit: String(CHATBOT_CONTEXT_LIMITS.historyPageMessages),
    });
    if (before) {
      query.set("before", before);
    }

    const page = await discordRequest<DiscordMessage[]>(
      `/channels/${channelId}/messages?${query}`,
    );

    for (const message of page) {
      const withinHistoryWindow = new Date(message.timestamp) >= cutoff;
      const needsBackfill = messages.length < messageLimit;

      if (
        isConversationContextMessage(message, requestMessageId, botUserId) &&
        (withinHistoryWindow || needsBackfill)
      ) {
        messages.push(toChatbotMessage(message, botUserId));
      }

      if (messages.length >= messageLimit) {
        return messages.slice(0, messageLimit).reverse();
      }
    }

    const oldestMessage = page.at(-1);
    if (
      page.length < CHATBOT_CONTEXT_LIMITS.historyPageMessages ||
      !oldestMessage
    ) {
      break;
    }

    if (oldestMessage.id === before) break;

    before = oldestMessage.id;
  }

  return messages.reverse();
}
