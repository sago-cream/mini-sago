import { prepareChatSession } from "./chat-session";
export { addGuildExpressionForRequest } from "./chat-session";
import { ActiveTurn, type ActiveTurns } from "./active-turn";
import { actionSummary } from "./action-results";
import { privateContext } from "./private-context";

import {
  endDeveloperThreadTarget,
  requestsNewDeveloperThread,
} from "./developer-thread-control";

import { DeveloperThreadStore } from "./developer-thread-store";
import { DeveloperTaskRegistry, T3SubmissionUnknown } from "./t3-coding";
export {
  DeveloperTaskRegistry,
  developerThreadName,
  createDeveloperThread,
} from "./t3-coding";

import { createFeatureAccess } from "../discord/feature-access";
import { featureCapability, featureForTool } from "../discord/features";

import { WebhookLoopTracker } from "./webhook-loop";

import { timing, type TimingSink } from "../observability/timing";
import { updateCalendarDraftDiscussion } from "./calendar/calendar-confirmation";

import { randomUUID } from "node:crypto";

import type { ChatbotAccessConfig } from "./access";
import {
  macAgentBridge,
  type MacAgentJobResult,
  type WorkflowLease,
} from "./bridge";

import {
  registerChatbotMcpSession,
  type ChatbotMcpSessionSnapshot,
  type ChatbotMcpSessionHandlers,
} from "./mcp";

import { getGuildMemoryStore, type GuildMemoryStore } from "./guild-memory";
import type {
  ChatbotCapability,
  ChatbotFailureKind,
  ChatbotAddressingMode,
  ChatbotExecutionRoute,
  ChatbotOutgoingFile,
  ChatbotJob,
  ExecutionRouteJob,
  AnswerJob,
} from "../../contracts/worker-contract";
import { parseChatbotAnswerDecision } from "../../contracts/answer-contract";

import {
  DiscordReactionBroker,
  type DiscordReactionCapabilities,
} from "../discord/api/reactions";

import {
  toChatbotMessage,
  type DiscordMessage,
  type DiscordRequest,
} from "./chatbot-context";
import {
  executionRouteOrChat,
  missingDeveloperRepositoryResponse,
  parseExecutionRoute,
} from "./chatbot-routing";
import {
  ChannelQuietTracker,
  isChannelQuietRequest,
  isChannelWakeRequest,
} from "../discord/channel-quiet";
import { type FeatureAvailabilityStore } from "../discord/feature-availability";

export {
  canMemberSearchChannel,
  getNearbyHumanMessages,
  getRecentHumanMessages,
  isConversationContextMessage,
  isHumanContextMessage,
  lookupGuildMembers,
  searchGuildMessages,
  toChatbotMessage,
} from "./chatbot-context";
export type { DiscordRequest } from "./chatbot-context";
export {
  executionRouteOrChat,
  missingDeveloperRepositoryResponse,
  parseExecutionRoute,
  parsePreviousTraceLookup,
} from "./chatbot-routing";
export { parseChatbotAnswerDecision } from "../../contracts/answer-contract";

import {
  DISCORD_MESSAGE_LIMIT,
  formatDiscordAnswers,
  postChatbotResponse,
} from "./response-delivery";
export {
  formatDiscordAnswer,
  formatDiscordAnswers,
  postChatbotResponse,
} from "./response-delivery";
const TYPING_REFRESH_MS = 8_000;
const ACTIVE_CONVERSATION_TTL_MS = 90_000;

export const webhookLoops = new WebhookLoopTracker();

export function chatbotFailureReply(kind: ChatbotFailureKind) {
  if (kind === "unavailable") {
    return "我現在暫時忙不過來 稍後再試一次";
  }
  if (kind === "timeout") {
    return "我沒等到操作結果 先確認一下再重試";
  }
  return "我這次沒完成 稍後再試一次";
}

export function supplementalCapabilities({
  isOwner,
  hasAttachments,
  hasReactions,
  availableRepositories,
  chatbotRepository,
  executionRoute,
}: {
  isOwner: boolean;
  hasAttachments: boolean;
  hasReactions: boolean;
  availableRepositories: string[];
  chatbotRepository?: string;
  executionRoute: ChatbotExecutionRoute;
}): ChatbotCapability[] {
  const capabilities: ChatbotCapability[] = [
    featureCapability("conversation", { availability: "available" }),
    featureCapability("nthu_campus", { availability: "available" }),
  ];

  if (hasReactions) {
    capabilities.push(
      featureCapability("message_reactions", { availability: "available" }),
    );
  }
  capabilities.push(
    featureCapability("attachment_understanding", {
      availability: hasAttachments ? "available" : "conditional",
      ...(!hasAttachments
        ? { condition: "The request must include or reply to an attachment." }
        : {}),
    }),
    featureCapability("media_processing", {
      availability: "conditional",
      condition:
        "A supported attachment and a compatible chat worker are required; outputs are temporary and bounded.",
    }),
    featureCapability("image_generation", {
      availability: "conditional",
      condition:
        "A compatible Linux worker with OpenAI Image API access is required. Outputs are returned as Discord attachments and reusable media IDs.",
    }),
  );
  if (isOwner && availableRepositories.length > 0) {
    capabilities.push(
      featureCapability("repository_work", {
        availability: executionRoute === "oracle" ? "available" : "conditional",
        condition:
          executionRoute === "oracle"
            ? "This owner request runs in its linked T3 coding session."
            : "The owner must identify a registered T3 project. The T3 project controls the model, tools, and permissions.",
      }),
    );
  }
  if (isOwner && chatbotRepository) {
    capabilities.push(
      featureCapability("self_development", {
        availability: executionRoute === "oracle" ? "available" : "conditional",
        condition:
          executionRoute === "oracle"
            ? "This owner request runs in its linked T3 coding session."
            : "The owner must request a workflow investigation, an Oracle T3 Codex upgrade, a change to your behavior or implementation, or deployment of the configured chatbot repository.",
      }),
    );
  }
  if (isOwner) {
    capabilities.push(
      featureCapability("mac_file_delivery", {
        availability: executionRoute === "mac" ? "available" : "conditional",
        condition:
          executionRoute === "mac"
            ? "This request has already been routed to the connected Mac."
            : "The owner must explicitly request a file and a compatible Mac worker must be connected.",
      }),
    );
  }

  return capabilities;
}

type ActiveConversation = {
  requesterUserId: string;
  expiresAt: number;
  activeAfterSequence: number;
};

export class ChatbotConversationTracker {
  private conversations = new Map<string, ActiveConversation>();
  private receivedSequence = 0;

  constructor(
    private readonly ttlMs = ACTIVE_CONVERSATION_TTL_MS,
    private readonly now = () => Date.now(),
  ) {}

  recordMessage() {
    this.receivedSequence += 1;
    return this.receivedSequence;
  }

  activate(channelId: string, requesterUserId: string) {
    const now = this.now();
    for (const [activeChannelId, conversation] of this.conversations) {
      if (conversation.expiresAt <= now) {
        this.conversations.delete(activeChannelId);
      }
    }
    this.conversations.set(channelId, {
      requesterUserId,
      expiresAt: now + this.ttlMs,
      activeAfterSequence: this.receivedSequence,
    });
  }

  take(message: DiscordMessage, receivedSequence: number) {
    const conversation = this.conversations.get(message.channel_id);
    if (!conversation) return false;

    if (receivedSequence <= conversation.activeAfterSequence) {
      return false;
    }

    this.conversations.delete(message.channel_id);
    return (
      conversation.expiresAt > this.now() &&
      message.author?.id === conversation.requesterUserId &&
      !message.mentions?.length
    );
  }
}

export async function executeChatbotAnswerDecision({
  content,
  message,
  reactionBroker,
  reactionCapabilities,
  discordRequest,
}: {
  content: string;
  message: Pick<ChatbotMention, "id" | "channel_id">;
  reactionBroker?: Pick<DiscordReactionBroker, "addReaction">;
  reactionCapabilities?: DiscordReactionCapabilities;
  discordRequest: DiscordRequest;
}) {
  const decision = parseChatbotAnswerDecision(content);
  let reacted = false;
  if (decision.reactionEmoji && reactionBroker && reactionCapabilities) {
    try {
      reacted = await reactionBroker.addReaction({
        channelId: message.channel_id,
        messageId: message.id,
        emoji: decision.reactionEmoji,
        capabilities: reactionCapabilities,
        discordRequest,
      });
    } catch {
      console.warn("Discord mention reaction failed.");
    }
  }
  return { reply: decision.reply, reacted };
}

export type ChatbotMention = DiscordMessage;

export type ChatbotInvocation = {
  visibility?: "private";
  request: string;
  addressingMode: ChatbotAddressingMode;
  chatOnly?: boolean;
  recentContext?: boolean;
  silent?: boolean;
  dismiss?: () => Promise<void>;
  respond?: (
    content: string | string[] | null,
    files?: ChatbotOutgoingFile[],
  ) => Promise<void>;
};

export function extractMentionRequest(
  content: string,
  botUserId: string,
  botRoleIds: ReadonlySet<string> = new Set(),
) {
  const mentionPattern = new RegExp(`<@!?${botUserId}>`, "g");
  let addressed = false;
  let request = content.replace(mentionPattern, () => {
    addressed = true;
    return "";
  });

  request = request.replace(/<@&(\d{17,20})>/gu, (mention, roleId) => {
    if (!botRoleIds.has(roleId)) return mention;
    addressed = true;
    return "";
  });

  return addressed ? request.trim() : null;
}

export function extractChatbotRequest(
  message: ChatbotMention,
  botUserId: string,
  accessConfig: ChatbotAccessConfig,
) {
  const content = message.content ?? "";
  const mentionRequest = extractMentionRequest(
    content,
    botUserId,
    accessConfig.roleIds,
  );

  if (mentionRequest !== null) {
    return mentionRequest;
  }

  if (!message.guild_id && message.author?.id === accessConfig.ownerUserId) {
    return content.trim();
  }

  return message.referenced_message?.author?.id === botUserId &&
    message.mentions?.some((user) => user.id === botUserId)
    ? content.trim()
    : null;
}

export function chatbotAddressingMode(
  message: ChatbotMention,
  botUserId: string,
  accessConfig: ChatbotAccessConfig,
): ChatbotAddressingMode | null {
  if (
    message.referenced_message?.author?.id === botUserId &&
    message.mentions?.some((user) => user.id === botUserId)
  ) {
    return "reply";
  }
  if (
    extractMentionRequest(
      message.content ?? "",
      botUserId,
      accessConfig.roleIds,
    ) !== null
  ) {
    return "mention";
  }
  if (!message.guild_id && message.author?.id === accessConfig.ownerUserId) {
    return "dm";
  }
  return null;
}

export function isChatbotAuthorized(
  userId: string,
  accessConfig: ChatbotAccessConfig,
  guildId?: string,
  channelId?: string,
  featureAvailability?: FeatureAvailabilityStore,
  roleIds?: readonly string[],
) {
  return (
    userId === accessConfig.ownerUserId ||
    (featureAvailability
      ? createFeatureAccess(
          "chatbot",
          {
            guildId,
            channelId,
            roleIds,
            requesterId: userId,
            ownerId: accessConfig.ownerUserId,
          },
          featureAvailability,
        ).available()
      : (guildId !== undefined && accessConfig.guildIds.has(guildId)) ||
        (channelId !== undefined && accessConfig.channelIds.has(channelId)))
  );
}

type TaskMcpSession = Pick<
  ReturnType<typeof registerChatbotMcpSession>,
  "extend" | "revoke" | "snapshot"
>;

class ChatbotRequestResources {
  private session?: TaskMcpSession;
  private released = false;

  constructor(readonly workflow?: WorkflowLease) {}

  attachSession(session: TaskMcpSession) {
    this.session = session;
  }

  release() {
    if (this.released) return;
    this.released = true;
    const snapshot = this.session?.snapshot();
    this.session?.revoke();
    this.workflow?.release();
    return snapshot;
  }
}

const developerTasks = new DeveloperTaskRegistry(
  undefined,
  new DeveloperThreadStore(),
);

export function handleDeveloperInteraction(
  ...args: Parameters<DeveloperTaskRegistry["handleInteraction"]>
) {
  return developerTasks.handleInteraction(...args);
}

export function startDeveloperThreadRelay(
  discord: DiscordRequest,
  ownerUserId: string,
) {
  developerTasks.startRelay(discord, ownerUserId);
}

async function withTyping<T>(
  channelId: string,
  discordRequest: DiscordRequest,
  task: () => Promise<T>,
  nonBlocking = false,
) {
  const initialTyping = discordRequest(`/channels/${channelId}/typing`, {
    method: "POST",
  }).catch(() => undefined);
  if (!nonBlocking) await initialTyping;
  const timer = setInterval(() => {
    void discordRequest(`/channels/${channelId}/typing`, {
      method: "POST",
    }).catch(() => undefined);
  }, TYPING_REFRESH_MS);

  try {
    return await task();
  } finally {
    clearInterval(timer);
  }
}

export type ChatbotExecutionOptions = {
  communityOnly?: boolean;
  fxPortfolio?: () => Promise<string | undefined>;
  activeTurns?: ActiveTurns;
  onTiming?: TimingSink;
  nonBlockingTyping?: boolean;
  lazyPreviousTrace?: boolean;
  /** A gateway cache callback. Unknown state conservatively uses an explicit reply. */
  latestMessageId?: () => string | undefined;
  onResponse?: (sent: DiscordMessage) => void;
  routeRequest?: (job: ExecutionRouteJob) => Promise<string | undefined>;
};

export async function handleChatbotMention(
  input: Parameters<typeof handleChatbotMentionRequest>[0],
) {
  const active = input.executionOptions?.activeTurns;
  const { message } = input;
  if (!active || input.invocation || !message.author?.id)
    return handleChatbotMentionRequest(input);
  const turn = new ActiveTurn(message.author.id, message.id);
  try {
    for (;;) {
      const handled = await handleChatbotMentionRequest({ ...input, turn });
      if (!turn.signal.aborted || !turn.corrections.length) return handled;
      turn.controller = new AbortController();
    }
  } finally {
    active.finish(turn);
  }
}

async function handleChatbotMentionRequest({
  turn,
  message,
  botUserId,
  discordRequest,
  accessConfig: admissionConfig,
  reactionBroker,
  conversationTracker,
  quietTracker,
  webhookLoopTracker = webhookLoops,
  receivedSequence,
  invocation,
  featureAvailability,
  guildMemoryStore = getGuildMemoryStore(),
  executionOptions = {},
  developerTaskRegistry = developerTasks,
}: {
  message: ChatbotMention;
  botUserId: string;
  discordRequest: DiscordRequest;
  accessConfig: ChatbotAccessConfig;
  reactionBroker?: DiscordReactionBroker;
  conversationTracker?: ChatbotConversationTracker;
  quietTracker?: ChannelQuietTracker;
  webhookLoopTracker?: WebhookLoopTracker;
  receivedSequence?: number;
  invocation?: ChatbotInvocation;
  featureAvailability?: FeatureAvailabilityStore;
  guildMemoryStore?: Pick<GuildMemoryStore, "ensure" | "mutate">;
  executionOptions?: ChatbotExecutionOptions;
  turn?: ActiveTurn;
  developerTaskRegistry?: DeveloperTaskRegistry;
}) {
  // Preserve admission for the owner, but expose no owner identity to tools
  // or developer routing in a shared public room.
  const accessConfig = executionOptions.communityOnly
    ? { ...admissionConfig, ownerUserId: "" }
    : admissionConfig;
  const clock = timing(executionOptions.onTiming);
  clock.mark("handler.received");
  const requesterUserId = message.author?.id;
  const respond = (
    content: string | string[] | null,
    files: ChatbotOutgoingFile[] = [],
  ) =>
    invocation?.respond
      ? invocation.respond(content, files)
      : postChatbotResponse(
          message,
          content,
          discordRequest,
          files,
          executionOptions.latestMessageId,
          executionOptions.onResponse,
          turn,
          executionOptions.activeTurns,
        ).catch((error) => {
          if (turn?.signal.aborted && error?.name === "AbortError") return;
          throw error;
        });

  if (!requesterUserId || requesterUserId === botUserId) {
    return false;
  }

  webhookLoopTracker.observe(message, botUserId);

  if (
    !invocation &&
    requesterUserId === accessConfig.ownerUserId &&
    !message.author?.bot &&
    !message.webhook_id
  ) {
    const target = endDeveloperThreadTarget(
      extractChatbotRequest(message, botUserId, accessConfig) ??
        message.content ??
        "",
      message.channel_id,
    );
    if (target) {
      const end = () =>
        developerTaskRegistry.end(
          target,
          message.guild_id ?? "",
          accessConfig.ownerUserId,
          discordRequest,
        );
      const result = await developerTaskRegistry.recover(target, end);
      if (result.status === "not_found")
        await respond(
          "No active or saved development task was found for that thread in this server.",
        );
      return true;
    }
  }

  const currentTask = executionOptions.communityOnly
    ? undefined
    : developerTaskRegistry.saved(message.channel_id);
  const newDeveloperThread =
    !invocation &&
    Boolean(message.guild_id) &&
    requesterUserId === accessConfig.ownerUserId &&
    !message.author?.bot &&
    !message.webhook_id &&
    requestsNewDeveloperThread(
      extractChatbotRequest(message, botUserId, accessConfig) ??
        message.content ??
        "",
      Boolean(currentTask),
    );
  if (!invocation && currentTask && !newDeveloperThread) {
    return developerTaskRegistry.handle(
      message,
      botUserId,
      accessConfig,
      discordRequest,
    );
  }

  const automaticFollowups = createFeatureAccess(
    "automatic_followups",
    {
      guildId: message.guild_id,
      channelId: message.channel_id,
      roleIds: message.member?.roles,
      requesterId: requesterUserId,
      ownerId: accessConfig.ownerUserId,
    },
    featureAvailability,
  );
  let addressingMode =
    invocation?.addressingMode ??
    chatbotAddressingMode(message, botUserId, accessConfig);
  let request =
    invocation?.request ??
    extractChatbotRequest(message, botUserId, accessConfig);
  if (
    newDeveloperThread &&
    currentTask?.requesterUserId === requesterUserId &&
    currentTask.guildId === message.guild_id
  ) {
    request ??= message.content?.trim() ?? "";
    addressingMode ??= "continuation";
  }
  if (
    request === null &&
    receivedSequence !== undefined &&
    conversationTracker?.take(message, receivedSequence) &&
    automaticFollowups.available()
  ) {
    request = message.content?.trim() ?? "";
    addressingMode = "continuation";
  }
  if (turn?.corrections.length) {
    request = [request ?? message.content ?? "", ...turn.corrections].join(
      "\n",
    );
    addressingMode ??= "continuation";
  }
  if (request === null) {
    return false;
  }

  if (
    !isChatbotAuthorized(
      requesterUserId,
      admissionConfig,
      message.guild_id,
      message.channel_id,
      featureAvailability,
      message.member?.roles,
    )
  ) {
    if (!message.guild_id) {
      return false;
    }

    if (!webhookLoopTracker.allowResponse(message)) return true;

    const content = `在這個伺服器裡我暫時只聽 <@${admissionConfig.ownerUserId}> 的 抱歉啦`;
    await respond(content);
    return true;
  }

  if (quietTracker?.isPaused(message.channel_id)) {
    if (
      addressingMode !== "continuation" &&
      isChannelWakeRequest(request || message.content || "")
    ) {
      quietTracker.wake(message.channel_id);
    } else {
      return true;
    }
  }

  if (!webhookLoopTracker.allowResponse(message)) return true;

  const acquired = macAgentBridge.acquireWorkflow(["chat"]);

  if (acquired.status === "offline") {
    const content = "我現在沒接上工作機 晚點再叫我一次 💤";
    await respond(content);
    return true;
  }

  if (acquired.status === "busy") {
    const content = "我正在幫別人做事 等我一下下";
    await respond(content);
    return true;
  }

  if (turn) executionOptions.activeTurns?.bind(message.channel_id, turn);
  const workflow = acquired.workflow;
  let result: MacAgentJobResult;
  let developerTaskStarted = false;
  const resources = new ChatbotRequestResources(workflow);
  let savedMemoryAction: "add" | "replace" | "remove" | undefined;

  let mcpSnapshot: ChatbotMcpSessionSnapshot = {
    searchUnavailable: false,
  };
  let reactionCapabilities: DiscordReactionCapabilities | undefined;
  try {
    const execute = async () => {
      const codingRepositoriesPromise =
        requesterUserId === accessConfig.ownerUserId &&
        !invocation?.chatOnly &&
        !isChannelQuietRequest(request)
          ? developerTaskRegistry.availableRepositories()
          : Promise.resolve([]);
      let executionRoute: ChatbotExecutionRoute = "chat";
      let selectedRepository: string | undefined;
      let developerThreadTitle: string | undefined;
      let codingRepositories: string[] = [];
      const chatbotRepository = process.env.MINISAGO_CHATBOT_REPOSITORY?.trim();
      const prepared = await prepareChatSession({
        turn,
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
        guildMemoryStore,
        developerTaskRegistry,

        onMemory: (action) => {
          savedMemoryAction = action;
        },
      });
      const { requestMessage, messages, serverMemory, mcpSession } = prepared;
      reactionCapabilities = prepared.reactionCapabilities;
      resources.attachSession(mcpSession);
      turn?.signal.throwIfAborted();
      if (
        requesterUserId === accessConfig.ownerUserId &&
        !invocation?.chatOnly &&
        !isChannelQuietRequest(request)
      ) {
        codingRepositories = await codingRepositoriesPromise;
        const routeJob: ChatbotJob = {
          id: randomUUID(),
          requesterUserId,
          guildId: message.guild_id,
          purpose: "execution_route",
          channelId: message.channel_id,
          requestMessageId: message.id,
          request,
          requestMessage,
          messages,
          capabilities: [
            ...mcpSession.capabilities,
            featureCapability("image_generation", {
              availability: "conditional",
              condition:
                "A compatible Linux worker with OpenAI Image API access is required.",
            }),
          ],
          availableRepositories: codingRepositories,
          ...(newDeveloperThread &&
          currentTask &&
          currentTask.guildId === message.guild_id &&
          currentTask.requesterUserId === requesterUserId &&
          codingRepositories.includes(currentTask.repository)
            ? { currentRepository: currentTask.repository }
            : {}),
          ...(chatbotRepository
            ? { chatbotRepository: chatbotRepository }
            : {}),
        };
        const routeDone = clock.start("host.routing");
        const fastRoute = executionOptions.routeRequest
          ? await clock.span("host.jev", () =>
              executionOptions.routeRequest!(routeJob),
            )
          : undefined;
        turn?.signal.throwIfAborted();
        const routeDispatch =
          fastRoute === undefined ? workflow.dispatch(routeJob) : undefined;
        let route = parseExecutionRoute("", codingRepositories);
        if (fastRoute !== undefined)
          route = parseExecutionRoute(fastRoute, codingRepositories);
        if (routeDispatch?.status === "accepted") {
          const routeResult = await (turn
            ? turn.waitFor(routeDispatch)
            : routeDispatch.result);
          route = parseExecutionRoute(
            routeResult.ok ? routeResult.content : "",
            codingRepositories,
          );
        }
        routeDone();
        executionRoute = executionRouteOrChat(route.route);
        selectedRepository = route.repository;
        if (newDeveloperThread) {
          executionRoute = "oracle";
        }
        developerThreadTitle = route.threadTitle;

        const missingRepository = missingDeveloperRepositoryResponse(
          executionRoute,
          selectedRepository,
          codingRepositories,
        );
        if (missingRepository) {
          return { ok: true as const, content: missingRepository };
        }
        const workerRoute =
          executionRoute === "oracle"
            ? { status: "accepted" as const }
            : workflow.route(
                executionRoute === "mac" ? ["mac"] : ["chat"],
                selectedRepository,
              );
        if (workerRoute.status !== "accepted") {
          return {
            ok: false as const,
            error:
              workerRoute.status === "busy"
                ? "The compatible worker is busy."
                : "No compatible worker is online.",
            failureKind: "unavailable" as const,
          };
        }
      }

      // Routing may have selected a different worker with its own trace state.
      if (executionRoute !== "oracle")
        await prepared.refreshTrace(executionOptions.lazyPreviousTrace);

      const requestCapabilities = supplementalCapabilities({
        isOwner: requesterUserId === accessConfig.ownerUserId,
        hasAttachments:
          requestMessage.attachments.length > 0 ||
          Boolean(requestMessage.referencedMessage?.attachments.length),
        hasReactions: Boolean(reactionCapabilities?.tools.length),
        availableRepositories: codingRepositories,
        chatbotRepository: codingRepositories.includes(chatbotRepository ?? "")
          ? chatbotRepository
          : undefined,
        executionRoute,
      });
      if (!invocation && automaticFollowups.available())
        requestCapabilities.push(
          featureCapability("automatic_followups", {
            availability: "available",
          }),
        );
      const fxPortfolio =
        executionOptions.communityOnly && executionRoute === "chat"
          ? await executionOptions.fxPortfolio?.()
          : undefined;
      const answerBase = {
        ...(fxPortfolio ? { fxPortfolio } : {}),
        id: randomUUID(),
        requesterUserId,
        guildId: message.guild_id,
        purpose: "answer" as const,
        visibility: invocation?.visibility ?? ("channel" as const),
        channelId: message.channel_id,
        requestMessageId: message.id,
        request,
        ...(addressingMode ? { addressingMode } : {}),
        requestMessage,
        messages,
        mcpAccessToken: mcpSession.token,
        capabilities: [...requestCapabilities, ...mcpSession.capabilities],
        ...(reactionCapabilities?.tools.length
          ? { availableTools: reactionCapabilities.tools }
          : {}),
        ...(serverMemory ? { serverMemory } : {}),
      };
      let job: AnswerJob;
      if (executionRoute === "oracle") {
        const repository = selectedRepository;
        if (!repository) {
          return {
            ok: false as const,
            error: "The router selected Oracle without a repository.",
            failureKind: "internal" as const,
          };
        }
        job = {
          ...answerBase,
          executionRoute,
          repository,
        };
      } else if (executionRoute === "mac") {
        job = { ...answerBase, executionRoute };
      } else {
        job = { ...answerBase, executionRoute };
      }

      turn?.signal.throwIfAborted();
      if (job.executionRoute === "oracle") {
        if (turn) turn.detached = true;
        resources.release();
        await developerTaskRegistry.start({
          message,
          job,
          title: developerThreadTitle,
          newThread: newDeveloperThread,
          discordRequest,
        });
        developerTaskStarted = true;
        return { ok: true as const, content: "" };
      }
      const answerDone = clock.start("host.answer_dispatch");
      const dispatch = workflow.dispatch(job);

      if (dispatch.status === "offline") {
        return {
          ok: false as const,
          error: "The worker disconnected.",
          failureKind: "unavailable" as const,
        };
      }

      if (dispatch.status === "busy") {
        return {
          ok: false as const,
          error: "The worker became busy.",
          failureKind: "unavailable" as const,
        };
      }

      const answerResult = await (turn
        ? turn.waitFor(dispatch)
        : dispatch.result);
      answerDone();
      return answerResult;
    };
    result = invocation?.silent
      ? await execute()
      : await withTyping(
          message.channel_id,
          discordRequest,
          execute,
          executionOptions.nonBlockingTyping,
        );
  } catch (error) {
    if (error instanceof T3SubmissionUnknown) {
      await respond(
        "開發任務可能已經送出，請先查看 T3 的工作階段再決定是否重送。",
      );
      return true;
    }
    if (!turn?.signal.aborted)
      console.error(`Chatbot request ${message.id} failed:`, error);
    result = {
      ok: false,
      error: "聊天機器人請求失敗",
      failureKind: "internal",
    };
  } finally {
    mcpSnapshot = resources.release() ?? mcpSnapshot;
  }
  if (turn && !turn.beginAction()) return true;

  if (developerTaskStarted) {
    clock.mark("handler.completed");
    return true;
  }
  if (quietTracker?.isPaused(message.channel_id)) return true;
  const promptDelivered = Boolean(
    mcpSnapshot.calendarDraftId || mcpSnapshot.splitPrompted,
  );
  let reacted = false;
  let reply: string | null = null;
  const files = result.ok ? (result.files ?? []) : [];
  if (result.ok) {
    const decision = await clock.span("host.answer_validation", () =>
      executeChatbotAnswerDecision({
        content: result.content,
        message,
        reactionBroker,
        reactionCapabilities,
        discordRequest,
      }),
    );
    reply = decision.reply;
    reacted ||= decision.reacted;
  } else if (!promptDelivered) {
    reply = chatbotFailureReply(result.failureKind);
  }

  if (
    savedMemoryAction &&
    (!result.ok || (!reply && !reacted && files.length === 0))
  ) {
    reply = {
      add: "我已記住這個伺服器的資訊了",
      replace: "我已更新這個伺服器的記憶了",
      remove: "我已移除這筆伺服器記憶了",
    }[savedMemoryAction];
  }

  if (!result.ok || (!reply && !reacted && !files.length)) {
    // Split drafts are announced by their own messages.
    const actions = mcpSnapshot.splitPrompted
      ? mcpSnapshot.actions?.filter(
          (a) => featureForTool(a.name) !== "split" || a.outcome !== "pending",
        )
      : mcpSnapshot.actions;
    const summary = actions?.some((a) => a.name !== "manage_server_memory")
      ? actionSummary(actions)
      : undefined;
    if (summary && (!mcpSnapshot.calendarDraftId || (actions?.length ?? 0) > 1))
      reply = summary;
  }
  if (mcpSnapshot.searchUnavailable && reply) {
    reply = `我剛剛翻不到伺服器的舊訊息 這次回答可能不太完整\n\n${reply}`;
  }
  if (!reply && !reacted && files.length === 0 && !promptDelivered) {
    reply = "我剛剛卡住了 晚點再叫我一次";
  }
  if (promptDelivered && !invocation && automaticFollowups.available())
    conversationTracker?.activate(message.channel_id, requesterUserId);
  if (reply || files.length > 0) {
    const content = reply ? formatDiscordAnswers(reply) : null;
    await clock.span("host.reply_delivery", async () => {
      if (
        mcpSnapshot.calendarDraftId &&
        reply &&
        reply.length <= DISCORD_MESSAGE_LIMIT &&
        files.length === 0 &&
        (await updateCalendarDraftDiscussion(
          mcpSnapshot.calendarDraftId,
          reply,
          discordRequest,
        ))
      )
        return;
      await respond(content, files);
      if (invocation?.visibility === "private" && result.ok && reply)
        privateContext.remember(
          message.channel_id,
          requesterUserId,
          toChatbotMessage(message, botUserId),
          reply,
        );
    });
    if (turn?.signal.aborted) return true;
    clock.mark("handler.completed");
    if (!invocation && automaticFollowups.available()) {
      conversationTracker?.activate(message.channel_id, requesterUserId);
    }
  }

  if (
    files.length === 0 &&
    (mcpSnapshot.calendarDraftId || (mcpSnapshot.splitPrompted && !reply))
  )
    await invocation?.dismiss?.();
  return true;
}

/** Rebuild tools from current Discord identity and policy, without dispatching a worker. */
export async function withDeveloperMcpSession(
  message: ChatbotMention,
  botUserId: string,
  discordRequest: DiscordRequest,
  accessConfig: ChatbotAccessConfig,
  operation: (
    session: ReturnType<typeof registerChatbotMcpSession>,
  ) => Promise<void>,
  prepareThread?: { threadId: string; repository: string },
  continuationHandlers?: Pick<
    ChatbotMcpSessionHandlers,
    "continueInChat" | "getChatContinuation"
  >,
  developerTaskRegistry = developerTasks,
) {
  const requesterUserId = message.author?.id;
  if (
    !requesterUserId ||
    requesterUserId === botUserId ||
    !isChatbotAuthorized(
      requesterUserId,
      accessConfig,
      message.guild_id,
      message.channel_id,
      undefined,
      message.member?.roles,
    )
  )
    throw new Error(
      "Developer tools are unavailable for this Discord context.",
    );
  const { mcpSession } = await prepareChatSession({
    message,
    botUserId,
    discordRequest,
    accessConfig,
    requesterUserId,
    request: message.content ?? "",
    clock: timing(),
    developer: true,
    developerTaskRegistry,
    prepareThread,
    continuationHandlers,
  });
  try {
    await operation(mcpSession);
  } finally {
    mcpSession.revoke();
  }
}

export function savedDeveloperToolThread(t3ThreadId: string) {
  return developerTasks.store
    .list()
    .find((task) => task.t3?.threadId === t3ThreadId);
}
