import { measuredFetch } from "../observability/usage";
import { splitBridge } from "./split/split";
import { ActiveTurn } from "./active-turn";

import { privateContext } from "./private-context";
import { createHash } from "node:crypto";
import { mirrorChannel, type MirrorInput } from "../discord/channel-mirrors";
import { createMessageReactionReader } from "./message-reactions";

import { readGuildEmojiMedia } from "./emoji-media";

import { DeveloperTaskRegistry } from "./t3-coding";

import { createDiscordCommandManagement } from "../discord/application-commands";
import { updateCustomStatus } from "../discord/bot-management";
import {
  createFeatureAccess,
  withFeatureAccess,
} from "../discord/feature-access";

import { createCcxpSyncClient } from "./ccxp/ccxp-sync";

import { createCcxpMeetingsClient } from "./ccxp/ccxp-meetings";
import { timing } from "../observability/timing";
import { withCalendarConfirmation } from "./calendar/calendar-confirmation";
import { searchThreads } from "./threads-search";
import { readLink } from "./link-reader";
import { randomUUID } from "node:crypto";

import { createGoogleDriveClient } from "./drive/google-drive";
import { resolveDriveRequester } from "./drive/drive-discord-access";
import { createGoogleCalendarClient } from "./calendar/google-calendar";
import { createSettleUpHandler } from "./settle-up/confirmation";
import { createGoogleMailClient } from "./mail/google-mail";
import type { ChatbotAccessConfig } from "./access";
import { type WorkflowLease } from "./bridge";
import { CHATBOT_CONTEXT_LIMITS } from "./context-limits";
import { ChatbotMediaRegistry } from "./media-assets";
import {
  registerChatbotMcpSession,
  type ChatbotGuildEmojiRenameInput,
  type ChatbotGuildStickerDeleteInput,
  type ChatbotGuildExpressionInput,
  type ChatbotMcpSessionHandlers,
} from "./mcp";
import {
  createTripPlannerClient,
  type TripPlanEditInput,
} from "./trip-planner";
import { getGuildMemoryStore, type GuildMemoryStore } from "./guild-memory";
import type {
  ChatbotJob,
  ChatbotMemberResult,
  ChatbotMessage,
  ChatbotTraceContext,
  OracleAnswerJob,
  PreservedDeveloperTask,
} from "../../contracts/worker-contract";

import {
  DiscordReactionBroker,
  type DiscordReactionCapabilities,
} from "../discord/api/reactions";

import {
  addGuildEmojiFromMedia,
  addGuildStickerFromMedia,
  copyGuildEmoji,
  deleteGuildSticker,
  expressionRequestForMember,
  listGuildEmojis,
  listGuildStickers,
  listSharedEmojiGuilds,
  renameGuildEmoji,
  type ExpressionFetch,
} from "../discord/api/emojis";
import { getChatbotReminderScheduler } from "../discord/jobs/reminders";
import { sendChannelMessage } from "../discord/api/channel-messages";
import { createMemberMentionHandler } from "./member-mentions";
import {
  joinMemberVoiceChannel,
  leaveVoiceChannel,
} from "../discord/api/voice";
import {
  getNearbyHumanMessages,
  getRecentHumanMessages,
  createGuildMemberResolver,
  lookupGuildMembers,
  searchGuildMessages,
  toChatbotMessage,
  type DiscordMessage,
  type DiscordRequest,
  type DiscordSearchQuery,
} from "./chatbot-context";
import { parsePreviousTraceLookup } from "./chatbot-routing";
import { ChannelQuietTracker } from "../discord/channel-quiet";
import {
  type FeatureAvailabilityMutation,
  type FeatureAvailabilityStore,
} from "../discord/feature-availability";
import { managedServices } from "../discord/managed-services";

export async function addGuildExpressionForRequest({
  input,
  guildId,
  mediaRegistry,
  discordRequest,
  fetchEmoji,
}: {
  input: ChatbotGuildExpressionInput;
  guildId: string;
  mediaRegistry: ChatbotMediaRegistry;
  discordRequest: DiscordRequest;
  fetchEmoji?: ExpressionFetch;
}) {
  const destinationGuild = input.destinationGuild ?? guildId;

  if (input.emoji || input.sourceGuild) {
    if (input.kind === "sticker") {
      throw new Error(
        "Existing sticker copying is not supported; attach the sticker file instead.",
      );
    }
    if (!input.emoji || !input.sourceGuild) {
      throw new Error(
        "Provide both sourceGuild and emoji when copying an existing emoji.",
      );
    }
    return copyGuildEmoji({
      emoji: input.emoji,
      sourceGuild: input.sourceGuild,
      destinationGuild,
      name: input.name,
      discordRequest,
      fetchEmoji,
    });
  }

  if (!input.mediaId) {
    throw new Error(
      "Provide mediaId from an attachment, member avatar, or media tool output.",
    );
  }
  const media = await mediaRegistry.read(input.mediaId, fetchEmoji);
  if (input.kind === "sticker") {
    if (!input.tags) {
      throw new Error(
        "Provide a related Unicode emoji or search tag for the sticker.",
      );
    }
    return addGuildStickerFromMedia({
      destinationGuild,
      media,
      name: input.name,
      description: input.description,
      tags: input.tags,
      discordRequest,
    });
  }
  return addGuildEmojiFromMedia({
    destinationGuild,
    media,
    name: input.name,
    discordRequest,
  });
}

export async function prepareChatSession({
  message,
  botUserId,
  discordRequest,
  accessConfig,
  requesterUserId,
  request,
  clock,
  workflow,
  reactionBroker,
  quietTracker,
  invocation,
  featureAvailability,
  guildMemoryStore = getGuildMemoryStore(),
  developerTaskRegistry,
  developer,
  prepareThread,
  continuationHandlers,
  onMemory,
  turn,
}: {
  message: DiscordMessage;
  botUserId: string;
  discordRequest: DiscordRequest;
  accessConfig: ChatbotAccessConfig;
  reactionBroker?: DiscordReactionBroker;
  quietTracker?: ChannelQuietTracker;
  invocation?: { recentContext?: boolean; visibility?: "private" };
  featureAvailability?: FeatureAvailabilityStore;
  guildMemoryStore?: Pick<GuildMemoryStore, "ensure" | "mutate">;
  developerTaskRegistry: DeveloperTaskRegistry;
  requesterUserId: string;
  request: string;
  clock: ReturnType<typeof timing>;
  workflow?: WorkflowLease;
  prepareThread?: { threadId: string; repository: string };
  continuationHandlers?: Pick<
    ChatbotMcpSessionHandlers,
    "continueInChat" | "getChatContinuation"
  >;
  developer?: boolean;
  turn?: ActiveTurn;
  onMemory?: (action: "add" | "replace" | "remove") => void;
}) {
  let reactionCapabilities: DiscordReactionCapabilities | undefined;
  const historyDone = clock.start("host.nearby_history");
  const requestMessage = toChatbotMessage(message, botUserId);
  const messages = invocation?.recentContext
    ? await getRecentHumanMessages({
        channelId: message.channel_id,
        requestMessageId: message.id,
        botUserId,
        discordRequest,
        messageLimit: CHATBOT_CONTEXT_LIMITS.nearbyMessages,
      })
    : message.guild_id
      ? await getNearbyHumanMessages({
          channelId: message.channel_id,
          requestMessageId: message.id,
          botUserId,
          discordRequest,
        })
      : await getRecentHumanMessages({
          channelId: message.channel_id,
          requestMessageId: message.id,
          botUserId,
          discordRequest,
        });
  if (invocation?.visibility === "private")
    messages.push(...privateContext.read(message.channel_id, requesterUserId));
  historyDone();
  const mediaRegistry = new ChatbotMediaRegistry(undefined, discordRequest);
  mediaRegistry.registerMessages([requestMessage, ...messages]);
  const expressionRequest =
    requesterUserId === accessConfig.ownerUserId
      ? discordRequest
      : expressionRequestForMember(discordRequest, requesterUserId);
  let contextChannelId = message.channel_id;
  let contextRequestMessageId = message.id;
  let serverMemory: ChatbotJob["serverMemory"];
  if (message.guild_id) {
    try {
      const snapshot = await clock.span("host.guild_memory", () =>
        guildMemoryStore.ensure(message.guild_id!),
      );
      if (snapshot.entries.length) {
        serverMemory = {
          revision: snapshot.revision,
          entries: snapshot.entries.map(({ id, content }) => ({
            id,
            content,
          })),
        };
      }
    } catch {
      console.warn("Discord server memory unavailable.");
    }
  }
  type PreviousTrace = {
    status: "complete" | "not_found" | "unavailable";
    trace?: ChatbotTraceContext;
    developerTask?: PreservedDeveloperTask;
  };
  let previousTracePromise: Promise<PreviousTrace> | undefined;
  const getPreviousTrace = () =>
    (previousTracePromise ??= clock.span("host.previous_trace", async () => {
      if (!workflow) return { status: "unavailable" as const };
      const dispatch = workflow.dispatch({
        id: randomUUID(),
        requesterUserId,
        purpose: "trace_lookup",
        visibility: invocation?.visibility ?? "channel",
        channelId: message.channel_id,
        requestMessageId: message.id,
        request,
        requestMessage,
        messages: [],
      });
      if (dispatch.status !== "accepted")
        return { status: "unavailable" as const };
      const result = await dispatch.result;
      return result.ok
        ? parsePreviousTraceLookup(result.content)
        : { status: "unavailable" as const };
    }));

  if (message.guild_id && reactionBroker) {
    try {
      reactionCapabilities = await clock.span("host.reaction_discovery", () =>
        reactionBroker.discover({
          guildId: message.guild_id!,
          channelId: message.channel_id,
          botUserId,
          discordRequest,
        }),
      );
    } catch {
      console.warn("Discord reaction capabilities unavailable.");
    }
  }

  const resolveMember = message.guild_id
    ? createGuildMemberResolver({
        guildId: message.guild_id,
        channelId: message.channel_id,
        requestMessageId: message.id,
        discordRequest,
      })
    : undefined;
  const recentMessages = async (historyCount: number) => {
    const resolved = await (historyCount === 0
      ? Promise.resolve([])
      : historyCount <= CHATBOT_CONTEXT_LIMITS.nearbyMessages
        ? Promise.resolve(messages.slice(-historyCount))
        : getRecentHumanMessages({
            channelId: contextChannelId,
            requestMessageId: contextRequestMessageId,
            botUserId,
            discordRequest,
            messageLimit: historyCount,
          }));
    mediaRegistry.registerMessages(resolved);
    return resolved;
  };
  const searchMessages = message.guild_id
    ? async (queries: DiscordSearchQuery[]) => {
        const resolved = await searchGuildMessages({
          guildId: message.guild_id!,
          requesterUserId,
          requesterRoleIds: message.member?.roles,
          currentChannelId: contextChannelId,
          requestMessageId: contextRequestMessageId,
          queries,
          resolveMember,
          discordRequest,
        });
        mediaRegistry.registerMessages(resolved);
        return resolved;
      }
    : undefined;
  const lookupMembers = message.guild_id
    ? async (queries: string[]) => {
        const resolved = await lookupGuildMembers({
          guildId: message.guild_id!,
          queries,
          resolveMember,
          discordRequest,
        });
        return resolved.map(({ avatarUrl, ...result }) => {
          const avatarUrl128 = new URL(avatarUrl);
          avatarUrl128.pathname = avatarUrl128.pathname.replace(
            /\.[^.]+$/u,
            ".png",
          );
          avatarUrl128.searchParams.set("size", "128");
          return {
            ...result,
            avatar: mediaRegistry.registerUrl({
              filename: `${result.names[0] ?? "member"}-avatar.png`,
              contentType: "image/png",
              url: avatarUrl128.toString(),
            }),
          };
        });
      }
    : undefined;
  const reminderScheduler = getChatbotReminderScheduler();
  const featureContext = {
    guildId: message.guild_id,
    channelId: message.channel_id,
    roleIds: message.member?.roles,
    messageId: message.id,
    requesterId: requesterUserId,
    ownerId: accessConfig.ownerUserId,
    resolveRoleIds: async () =>
      (
        await resolveDriveRequester(
          { guildId: message.guild_id!, requesterId: requesterUserId },
          discordRequest,
        )
      ).roleIds,
  };
  const tripAccess = createFeatureAccess(
    "trip_planner",
    featureContext,
    featureAvailability,
  );
  const tripPlanner = tripAccess.available()
    ? createTripPlannerClient(process.env, `minisago-${message.id}`)
    : undefined;
  const calendar = createGoogleCalendarClient(
    process.env,
    featureContext,
    measuredFetch("Calendar"),
    featureAvailability,
  );
  const settleUp =
    invocation?.visibility === "private"
      ? undefined
      : createSettleUpHandler(
          process.env,
          featureContext,
          discordRequest,
          featureAvailability,
          measuredFetch("Settle Up"),
        );
  const drive = createGoogleDriveClient(
    process.env,
    {
      ...featureContext,
      resolveRequester: () =>
        resolveDriveRequester(
          {
            guildId: message.guild_id!,
            requesterId: requesterUserId,
          },
          discordRequest,
        ),
    },
    mediaRegistry,
    measuredFetch("Drive"),
    featureAvailability,
  );
  const ccxpMeetings = createCcxpMeetingsClient(
    process.env,
    featureContext,
    featureAvailability,
  );
  const ccxpSync = createCcxpSyncClient(
    process.env,
    {
      ...featureContext,
    },
    featureAvailability,
  );
  const mail = createGoogleMailClient(
    process.env,
    {
      ...featureContext,
      requesterId: requesterUserId,
      ownerId: accessConfig.ownerUserId,
    },
    measuredFetch("Mail"),
    featureAvailability,
  );
  const splitAccess = createFeatureAccess(
    "split",
    featureContext,
    featureAvailability,
  );
  const requestMcpHandlers: ChatbotMcpSessionHandlers = {
    usageGuild: message.guild_id,
    ...(splitBridge &&
    message.guild_id &&
    !message.webhook_id &&
    !message.author?.bot &&
    invocation?.visibility !== "private" &&
    !developer &&
    splitAccess.available()
      ? {
          split: await splitBridge.bind(
            {
              eventId: message.id,
              userId: requesterUserId,
              guildId: message.guild_id,
              channelId: message.channel_id,
              allowed: splitAccess.allowed,
            },
            discordRequest,
          ),
        }
      : {}),
    ...(developer && requesterUserId === accessConfig.ownerUserId
      ? continuationHandlers
      : {}),
    ...(message.guild_id
      ? {
          readMessageReactions: createMessageReactionReader({
            guildId: message.guild_id,
            channelId: message.channel_id,
            defaultMessageId: message.referenced_message?.id ?? message.id,
            discordRequest,
          }),
          mentionMembers: createMemberMentionHandler({
            guildId: message.guild_id,
            channelId: message.channel_id,
            requestMessageId: message.id,
            discordRequest,
            resolveMember,
          }),
        }
      : {}),
    ...(ccxpSync ? { ccxpSync } : {}),
    ...(ccxpMeetings ? { ccxpMeetings } : {}),
    searchThreads,
    readLink,
    mediaRegistry,
    ...(calendar
      ? {
          calendar: withCalendarConfirmation(
            calendar,
            {
              guildId: message.guild_id,
              channelId: message.channel_id,
              messageId: message.id,
              requesterId: requesterUserId,
            },
            discordRequest,
            createFeatureAccess("calendar", featureContext, featureAvailability)
              .allowed,
          ),
        }
      : {}),
    ...(drive ? { drive } : {}),
    ...(settleUp ? { settleUp } : {}),
    ...(mail ? { mail } : {}),
    ...(quietTracker
      ? {
          pauseChannelActivity: (durationMinutes?: number) =>
            quietTracker.pause(message.channel_id, durationMinutes),
        }
      : {}),
    ...(tripPlanner
      ? {
          readTripPlan: (input) =>
            withFeatureAccess(tripAccess, () => tripPlanner.read(input)),
          ...(tripPlanner.edit
            ? {
                editTripPlan: (input: TripPlanEditInput) =>
                  withFeatureAccess(
                    tripAccess,
                    () => tripPlanner.edit!(input),
                    false,
                  ),
              }
            : {}),
        }
      : {}),
    resolveContext: async ({
      historyCount,
      includePreviousTrace,
      memberQueries,
      queries,
    }) => {
      const historyPromise = recentMessages(historyCount)
        .then((resolvedMessages) => ({
          status: "complete" as const,
          messages: resolvedMessages,
        }))
        .catch(() => ({
          status: "unavailable" as const,
          messages: [] as ChatbotMessage[],
        }));
      const searchPromise =
        queries.length > 0
          ? searchMessages
            ? searchMessages(queries)
                .then((results) => ({
                  status: "complete" as const,
                  results,
                }))
                .catch(() => ({
                  status: "unavailable" as const,
                  results: [] as ChatbotMessage[],
                }))
            : Promise.resolve({
                status: "unavailable" as const,
                results: [] as ChatbotMessage[],
              })
          : Promise.resolve({
              status: "not_requested" as const,
              results: [] as ChatbotMessage[],
            });
      const membersPromise =
        memberQueries.length > 0
          ? lookupMembers
            ? lookupMembers(memberQueries)
                .then((results) => ({
                  status: "complete" as const,
                  results,
                }))
                .catch(() => ({
                  status: "unavailable" as const,
                  results: [] as ChatbotMemberResult[],
                }))
            : Promise.resolve({
                status: "unavailable" as const,
                results: [] as ChatbotMemberResult[],
              })
          : Promise.resolve({
              status: "not_requested" as const,
              results: [] as ChatbotMemberResult[],
            });

      const [history, search, members, previousTrace] = await Promise.all([
        historyPromise,
        searchPromise,
        membersPromise,
        includePreviousTrace
          ? getPreviousTrace()
          : Promise.resolve({ status: "not_requested" as const }),
      ]);
      return {
        history,
        search,
        members,
        previousTrace,
      };
    },
    ...(message.guild_id
      ? {
          listSharedGuilds: async () =>
            (await listSharedEmojiGuilds(expressionRequest)).map((guild) => ({
              ...guild,
              current: guild.id === message.guild_id,
            })),
          listGuildEmojis: (guild: string) =>
            listGuildEmojis({ guild, discordRequest: expressionRequest }),
          listGuildStickers: (guild?: string) =>
            listGuildStickers({
              guild: guild ?? message.guild_id!,
              discordRequest: expressionRequest,
            }),
          deleteGuildSticker: (input: ChatbotGuildStickerDeleteInput) =>
            deleteGuildSticker({
              guild: input.guild ?? message.guild_id!,
              sticker: input.sticker,
              discordRequest: expressionRequest,
            }),
          readGuildEmoji: (input: { emoji: string; guild?: string }) =>
            readGuildEmojiMedia({
              emoji: input.emoji,
              guild: input.guild ?? message.guild_id!,
              registry: mediaRegistry,
              discordRequest: expressionRequest,
            }),
          addGuildExpression: (input: ChatbotGuildExpressionInput) =>
            addGuildExpressionForRequest({
              input,
              guildId: message.guild_id!,
              mediaRegistry,
              discordRequest: expressionRequest,
            }),
          renameGuildEmoji: (input: ChatbotGuildEmojiRenameInput) =>
            renameGuildEmoji({
              guild: input.guild ?? message.guild_id!,
              emoji: input.emoji,
              name: input.name,
              discordRequest: expressionRequest,
            }),
        }
      : {}),
    ...(requesterUserId === accessConfig.ownerUserId && featureAvailability
      ? {
          listFeatureAvailability: () => featureAvailability.list(),
          configureFeatureAvailability: async (
            input: FeatureAvailabilityMutation,
          ) => {
            const target = await discordRequest<{ guild_id?: string }>(
              input.scope === "channel"
                ? `/channels/${input.targetId}`
                : `/guilds/${input.targetId}`,
            );
            const filters = [
              ...(input.allowRoleIds ?? []),
              ...(input.denyRoleIds ?? []),
            ];
            if (filters.length) {
              const guildId =
                input.scope === "guild" ? input.targetId : target.guild_id;
              if (!guildId)
                throw new Error("Role filters require a guild channel.");
              const roles = await discordRequest<Array<{ id: string }>>(
                `/guilds/${guildId}/roles`,
              );
              if (filters.some((id) => !roles.some((role) => role.id === id))) {
                throw new Error(
                  "Every role filter must belong to the target guild.",
                );
              }
            }
            return featureAvailability.configure(input);
          },
        }
      : {}),
    ...(requesterUserId === accessConfig.ownerUserId
      ? {
          managedServices: managedServices().handlers(
            async (channelId) => {
              const channel = await discordRequest<{ guild_id?: string }>(
                `/channels/${channelId}`,
              );
              if (!channel.guild_id)
                throw new Error(
                  "Service destinations must be Discord server channels.",
                );
              return channel.guild_id;
            },
            discordRequest,
            { requesterUserId, botUserId },
          ),
        }
      : {}),
    ...(requesterUserId === accessConfig.ownerUserId
      ? {
          inspectCodingModel: async (repository) => {
            const task = developerTaskRegistry.saved(
              prepareThread?.threadId ?? message.channel_id,
            );
            return developerTaskRegistry.inspectCodingModel(
              task?.requesterUserId === requesterUserId &&
                task.guildId === message.guild_id
                ? task
                : undefined,
              repository,
            );
          },
          discordCommands: createDiscordCommandManagement({
            discordRequest,
            applicationId: process.env.DISCORD_APPLICATION_ID?.trim(),
            currentGuildId: message.guild_id,
          }),
          updateCustomStatus,
          ...(message.guild_id
            ? {
                openDeveloperThread: async ({ task, repository, title }) => {
                  const repositories =
                    await developerTaskRegistry.availableRepositories();
                  const selected =
                    repository ??
                    prepareThread?.repository ??
                    developerTaskRegistry.saved(message.channel_id)
                      ?.repository ??
                    process.env.MINISAGO_CHATBOT_REPOSITORY?.trim();
                  if (!selected || !repositories.includes(selected))
                    throw new Error("Choose an available repository.");
                  const siblingRequestKey = createHash("sha256")
                    .update(JSON.stringify({ task, selected, title }))
                    .digest("hex");
                  await developerTaskRegistry.start({
                    message: { ...message, content: task },
                    title,
                    newThread: true,
                    siblingRequestKey,
                    discordRequest,
                    job: {
                      id: randomUUID(),
                      requesterUserId,
                      guildId: message.guild_id,
                      purpose: "answer",
                      executionRoute: "oracle",
                      channelId: message.channel_id,
                      requestMessageId: message.id,
                      request: task,
                      requestMessage: { ...requestMessage, content: task },
                      messages: [],
                      repository: selected,
                      mcpAccessToken: "",
                    } satisfies OracleAnswerJob,
                  });
                  const created = developerTaskRegistry.store
                    .list()
                    .find(
                      (entry) =>
                        entry.source?.requestKey === siblingRequestKey &&
                        entry.source?.channelId === message.channel_id &&
                        entry.guildId === message.guild_id &&
                        entry.requesterUserId === requesterUserId,
                    );
                  return {
                    status: created ? "complete" : "unavailable",
                    threadId: created?.threadId,
                    link: created?.t3?.link,
                  };
                },
                mirrorChannel: (input: MirrorInput) =>
                  mirrorChannel(
                    developerTaskRegistry.currentRequester(contextChannelId) ??
                      requesterUserId,
                    contextChannelId,
                    input,
                  ),
                endDeveloperThread: (threadId?: string) => {
                  if (
                    (developerTaskRegistry.currentRequester(contextChannelId) ??
                      requesterUserId) !== accessConfig.ownerUserId
                  )
                    throw new Error(
                      "Only the owner can end development threads.",
                    );
                  return developerTaskRegistry.recover(
                    threadId ?? prepareThread?.threadId ?? contextChannelId,
                    () =>
                      developerTaskRegistry.end(
                        threadId ?? prepareThread?.threadId ?? contextChannelId,
                        message.guild_id!,
                        accessConfig.ownerUserId,
                        discordRequest,
                      ),
                  );
                },
              }
            : {}),
          sendChannelMessage: (input: {
            content: string;
            channelId?: string;
            server?: string;
            channel?: string;
          }) =>
            sendChannelMessage({
              ...input,
              ...(developer &&
              !input.channelId &&
              !input.channel &&
              !input.server
                ? { channelId: message.channel_id }
                : {}),
              discordRequest,
            }),
        }
      : {}),
    ...(message.guild_id
      ? {
          readServerMemory: async () => ({
            status: "complete",
            ...(await guildMemoryStore.ensure(message.guild_id!)),
          }),
          manageServerMemory: async (
            input:
              | { action: "add"; content: string }
              | {
                  action: "replace";
                  entryId: string;
                  content: string;
                }
              | { action: "remove"; entryId: string },
          ) => {
            const result = await guildMemoryStore.mutate(
              message.guild_id!,
              input,
              message.id,
              requesterUserId,
            );
            onMemory?.(result.action);
            return {
              revision: result.revision,
              action: result.action,
              entryId: result.entryId,
            };
          },
        }
      : {}),
    ...(reminderScheduler
      ? {
          createReminder: async (input) => {
            const reminder = await reminderScheduler.create({
              ...input,
              requesterUserId,
              channelId: message.channel_id,
            });
            return {
              id: reminder.id,
              content: reminder.content,
              nextRunAt: reminder.nextRunAt,
              ...(reminder.cron ? { cron: reminder.cron } : {}),
              ...(reminder.timezone ? { timezone: reminder.timezone } : {}),
            };
          },
          listReminders: async () =>
            (await reminderScheduler.list(message.channel_id)).map(
              (reminder) => ({
                id: reminder.id,
                content: reminder.content,
                nextRunAt: reminder.nextRunAt,
                ...(reminder.cron ? { cron: reminder.cron } : {}),
                ...(reminder.timezone ? { timezone: reminder.timezone } : {}),
                ...(reminder.skipIfImagePosted
                  ? { skipIfImagePosted: reminder.skipIfImagePosted }
                  : {}),
              }),
            ),
          editReminder: async (input) => {
            const reminder = await reminderScheduler.edit({
              ...input,
              channelId: message.channel_id,
            });
            if (!reminder) return undefined;
            return {
              id: reminder.id,
              content: reminder.content,
              nextRunAt: reminder.nextRunAt,
              ...(reminder.cron ? { cron: reminder.cron } : {}),
              ...(reminder.timezone ? { timezone: reminder.timezone } : {}),
              ...(reminder.skipIfImagePosted
                ? { skipIfImagePosted: reminder.skipIfImagePosted }
                : {}),
            };
          },
          cancelReminder: (reminderId: string) =>
            reminderScheduler.cancel(message.channel_id, reminderId),
        }
      : {}),
    ...(message.guild_id
      ? {
          joinVoiceChannel: () =>
            joinMemberVoiceChannel(message.guild_id!, requesterUserId),
          leaveVoiceChannel: () => leaveVoiceChannel(message.guild_id!),
        }
      : {}),
  };
  const mcpSession = registerChatbotMcpSession(requestMcpHandlers, {
    beforeAction: turn ? () => turn.beginAction() : undefined,
    featureAccess: (feature) =>
      createFeatureAccess(feature, featureContext, featureAvailability),
  });

  return {
    mcpSession,
    requestMessage,
    messages,
    serverMemory,
    reactionCapabilities,
    refreshTrace: async (lazy = false) => {
      previousTracePromise = undefined;
      if (!lazy) await getPreviousTrace();
    },
  };
}
