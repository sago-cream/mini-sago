import { createHash } from "node:crypto";
import { z } from "zod";
import {
  createFeatureAccess,
  type FeatureAccessContext,
} from "../../discord/feature-access";
import type { FeatureAvailabilityStore } from "../../discord/feature-availability";
import type { DiscordRequest } from "../../discord/api/request";
import type { DiscordApplicationCommandInteraction } from "../../discord/interactions";
import { createGuildMemberResolver } from "../chatbot-context";
import { resolveDriveRequester } from "../drive/drive-discord-access";
import {
  bindSettleUpGroup,
  callSettleUpTool,
  findSettleUpTool,
  settleUpOAuth,
  settleUpReadTools,
  settleUpToolShape,
  settleUpWriteTools,
  withSettleUpMcp,
  type SettleUpWriteTool,
} from "./client";
import {
  activeSettleUpMember,
  configureMemberMapSchema,
  listUnlinkedSettleUpMembers,
  mentionedUserId,
  readSettleUpMemberMap,
  resolveSettleUpWriteMembers,
  setSettleUpMemberBinding,
} from "./member-map";
import { formatSettleUpPreview } from "./preview";
import { settleUpMcpSettings } from "./settings";

export const settleUpSchemas = {
  read_settle_up: z
    .object({
      action: z.enum([
        "describe_tools",
        "list_unmapped_members",
        ...settleUpReadTools,
      ]),
      arguments: z.record(z.string(), z.json()).optional(),
    })
    .strict(),
  prepare_settle_up_write: z
    .object({
      action: z.enum(settleUpWriteTools),
      arguments: z.record(z.string(), z.json()),
    })
    .strict(),
  configure_settle_up_member_map: configureMemberMapSchema,
};
type AccessStore = Pick<FeatureAvailabilityStore, "isEnabled">;
type Context = FeatureAccessContext & {
  guildId: string;
  channelId: string;
  requesterId: string;
  messageId: string;
};
type Draft = {
  context: Context;
  settingsHash: string;
  groupHash: string;
  toolHash: string;
  action: SettleUpWriteTool;
  args: Record<string, unknown>;
  usedBindings: Map<string, string>;
  suggestedBindings: Map<string, string>;
  preview: string;
  expires: number;
  responseId?: string;
  state: "posting" | "pending" | "saving" | "finished";
};

const drafts = new Map<string, Draft>();
const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const expire = () => {
  for (const [id, draft] of drafts) {
    if (
      draft.expires <= Date.now() &&
      draft.state !== "saving" &&
      draft.state !== "posting"
    )
      drafts.delete(id);
  }
};
function confirmationMessage(content: string, id?: string) {
  return {
    content,
    allowed_mentions: { parse: [] },
    components: id
      ? [
          {
            type: 1,
            components: [
              {
                type: 2,
                style: 3,
                label: "確認送出",
                custom_id: `settle-up-mcp:confirm:${id}`,
              },
              {
                type: 2,
                style: 2,
                label: "取消",
                custom_id: `settle-up-mcp:cancel:${id}`,
              },
            ],
          },
        ]
      : [],
  };
}

function availableSettings(env: NodeJS.ProcessEnv) {
  const settings = settleUpMcpSettings(env);
  if (!settings?.groupId) return undefined;
  try {
    if (settleUpOAuth(settings).tokens())
      return { ...settings, groupId: settings.groupId };
  } catch {
    // Credentials that cannot be loaded never enable access.
  }
  return undefined;
}

export function createSettleUpHandler(
  env: NodeJS.ProcessEnv,
  context: FeatureAccessContext & { messageId?: string },
  discord: DiscordRequest,
  availability?: AccessStore,
  request: typeof fetch = fetch,
) {
  const { guildId, channelId, requesterId, messageId } = context;
  if (!guildId || !channelId || !requesterId || !messageId) return undefined;
  const access = createFeatureAccess("settle_up_mcp", context, availability);
  if (!access.available()) return undefined;
  const settings = availableSettings(env);
  if (!settings) return undefined;
  const scope = { ...context, guildId, channelId, requesterId, messageId };
  const mapAccess = createFeatureAccess(
    "settle_up_member_map",
    scope,
    availability,
  );

  return {
    writeEnabled: settings.writeEnabled,
    configureMembers: mapAccess.available()
      ? async (raw: z.infer<typeof configureMemberMapSchema>) => {
          if (!(await mapAccess.allowed())) return { status: "forbidden" };
          const userId = mentionedUserId(raw.discord_user) ?? raw.discord_user;
          const memberId = raw.settle_up_member_id;
          if ((raw.action === "bind") !== Boolean(memberId))
            return {
              status: "invalid_arguments",
              detail: "Supply a Settle Up member ID for bind only.",
            };
          try {
            if (raw.action === "lookup") {
              const id = readSettleUpMemberMap(settings)[userId];
              return id
                ? { status: "complete", settle_up_member_id: id }
                : { status: "not_found" };
            }
            if (memberId) {
              await resolveDriveRequester(
                { guildId, requesterId: userId },
                discord,
              );
              const member = await withSettleUpMcp(
                settings,
                async (client) => {
                  const roster = await findSettleUpTool(client, "get_group");
                  const group = await callSettleUpTool(
                    client,
                    roster,
                    settings.groupId,
                    {},
                  );
                  return activeSettleUpMember(settings, group, memberId);
                },
                request,
              );
              if (!(await mapAccess.allowed())) return { status: "forbidden" };
              if (!member)
                return {
                  status: "invalid_arguments",
                  detail:
                    "Choose an active member from the configured Settle Up group.",
                };
            }
            const status = setSettleUpMemberBinding(settings, userId, memberId);
            return status === "already_bound"
              ? {
                  status: "invalid_input",
                  detail:
                    "This Discord user already has a different mapping. Remove the existing mapping before binding another.",
                }
              : { status };
          } catch {
            return {
              status: "unavailable",
              detail:
                "Could not access the member map or verify the Discord guild member.",
            };
          }
        }
      : undefined,
    async read(raw: z.infer<typeof settleUpSchemas.read_settle_up>) {
      if (!(await access.allowed())) return { status: "forbidden" };
      if (JSON.stringify(raw.arguments ?? {}).length > 1500)
        return { status: "invalid_arguments" };
      try {
        const result = await withSettleUpMcp(
          settings,
          async (client) => {
            if (raw.action === "describe_tools") {
              const allowed: readonly string[] = settings.writeEnabled
                ? [...settleUpReadTools, ...settleUpWriteTools]
                : settleUpReadTools;
              const { tools } = await client.listTools(undefined, {
                timeout: 20_000,
              });
              return tools
                .filter((tool) => allowed.includes(tool.name))
                .map(settleUpToolShape);
            }
            if (raw.action === "list_unmapped_members") {
              const roster = await findSettleUpTool(client, "get_group");
              const group = await callSettleUpTool(
                client,
                roster,
                settings.groupId,
                raw.arguments ?? {},
              );
              return listUnlinkedSettleUpMembers(settings, group);
            }
            const tool = await findSettleUpTool(client, raw.action);
            const input = { ...raw.arguments };
            if (raw.action === "list_transactions") {
              const limit = tool.inputSchema.properties?.limit;
              if (
                limit &&
                typeof limit === "object" &&
                "type" in limit &&
                limit.type === "integer"
              ) {
                if (input.limit === undefined) input.limit = 10;
                if (
                  typeof input.limit !== "number" ||
                  !Number.isInteger(input.limit) ||
                  input.limit < 1 ||
                  input.limit > 20
                )
                  throw new Error(
                    "Choose a transaction page size between 1 and 20.",
                  );
              }
            }
            return callSettleUpTool(client, tool, settings.groupId, input);
          },
          request,
        );
        if (!(await access.allowed())) return { status: "forbidden" };
        if (JSON.stringify(result).length > 24_000)
          return {
            status: "unavailable",
            detail: "Settle Up returned too much data. Try a smaller page.",
          };
        return { status: "complete", data: result };
      } catch {
        return {
          status: "unavailable",
          detail:
            "Could not read Settle Up. Check the connection and the MCP tool's arguments.",
        };
      }
    },
    async prepare(
      raw: z.infer<typeof settleUpSchemas.prepare_settle_up_write>,
    ) {
      if (!settings.writeEnabled || !(await access.allowed()))
        return { status: "forbidden" };
      expire();
      if (JSON.stringify(raw.arguments).length > 1700)
        return {
          status: "invalid_arguments",
          detail: "The confirmation preview is too long.",
        };
      const settingsHash = digest(settings);
      const id = digest([
        guildId,
        channelId,
        requesterId,
        messageId,
        settingsHash,
        raw,
      ]).slice(0, 40);
      try {
        const { group, toolHash } = await withSettleUpMcp(
          settings,
          async (client) => {
            const tool = await findSettleUpTool(client, raw.action);
            bindSettleUpGroup(tool, settings.groupId, raw.arguments);
            const roster = await findSettleUpTool(client, "get_group");
            const group = await callSettleUpTool(
              client,
              roster,
              settings.groupId,
              {},
            );
            return {
              group,
              toolHash: digest(tool.inputSchema),
            };
          },
          request,
        );
        const resolved = await resolveSettleUpWriteMembers(
          settings,
          requesterId,
          raw.action,
          raw.arguments,
          group,
          createGuildMemberResolver({ guildId, discordRequest: discord }),
        );
        if (!(await access.allowed())) return { status: "forbidden" };
        if (resolved.unresolvedUsers)
          return {
            status: "needs_clarification",
            reason: "unmapped_members",
            discord_users: resolved.unresolvedUsers,
            unmapped_members:
              JSON.stringify(resolved.unlinkedMembers).length <= 24_000
                ? resolved.unlinkedMembers
                : undefined,
            detail:
              "Ask the requester to confirm each identity using the listed active, unlinked names. If the list is empty or unavailable, ask for the exact Settle Up name. Draft the transaction only after they choose. A one-time selection does not create a permanent link.",
          };
        const {
          args,
          previewArgs,
          usedBindings,
          suggestedBindings,
          groupCurrency,
        } = resolved;
        const summary = formatSettleUpPreview(
          raw.action,
          previewArgs,
          groupCurrency,
        );
        if (!summary)
          return {
            status: "invalid_arguments",
            detail:
              "Could not show all transaction details for confirmation. Check the action fields and use verified Settle Up member names.",
          };
        const preview = suggestedBindings.size
          ? `${summary}\n\n請一併核對建議的成員對應。本次選擇只用於這筆交易。`
          : summary;
        if (preview.length > 1700)
          return {
            status: "invalid_arguments",
            detail: "The confirmation preview is too long.",
          };
        if (drafts.has(id)) return { status: "already_prepared" };
        if (drafts.size >= 200)
          return {
            status: "unavailable",
            detail: "Too many confirmation drafts.",
          };
        const draft: Draft = {
          context: scope,
          settingsHash,
          groupHash: digest(group),
          toolHash,
          action: raw.action,
          args,
          usedBindings,
          suggestedBindings,
          preview,
          state: "posting",
          expires: Date.now() + 15 * 60_000,
        };
        drafts.set(id, draft);
        try {
          const response = await discord<{ id: string }>(
            `/channels/${channelId}/messages`,
            {
              method: "POST",
              body: confirmationMessage(preview, id),
            },
          );
          draft.responseId = response.id;
          draft.state = "pending";
        } catch {
          drafts.delete(id);
          throw new Error("Could not post confirmation.");
        }
        return {
          status: "awaiting_confirmation",
          detail:
            "The requester must confirm in Discord before Settle Up receives the action.",
        };
      } catch {
        return {
          status: "unavailable",
          detail:
            "Could not prepare the Settle Up action. Check the write grant and arguments.",
        };
      }
    },
  };
}

export type SettleUpHandler = NonNullable<
  ReturnType<typeof createSettleUpHandler>
>;

export async function handleSettleUpConfirmation(
  interaction: DiscordApplicationCommandInteraction,
  discord: DiscordRequest,
  env: NodeJS.ProcessEnv = process.env,
  availability?: AccessStore,
  request: typeof fetch = fetch,
) {
  const match =
    interaction.type === 3 &&
    /^settle-up-mcp:(confirm|cancel):([a-f0-9]{40})$/u.exec(
      interaction.data?.custom_id ?? "",
    );
  if (!match) return false;
  const acknowledge = (type: number, data?: unknown) =>
    discord(`/interactions/${interaction.id}/${interaction.token}/callback`, {
      method: "POST",
      authenticated: false,
      body: { type, ...(data ? { data } : {}) },
    });
  expire();
  const draft = drafts.get(match[2]!);
  if (
    !draft ||
    draft.state !== "pending" ||
    !draft.responseId ||
    interaction.guild_id !== draft.context.guildId ||
    interaction.channel_id !== draft.context.channelId ||
    interaction.member?.user?.id !== draft.context.requesterId
  ) {
    await acknowledge(4, {
      content: "這個確認已失效、正在處理，或不屬於你。",
      flags: 64,
    });
    return true;
  }

  draft.state = "saving";
  try {
    await acknowledge(6);
  } catch {
    draft.state = "pending";
    return true;
  }
  let result = "已取消，未送出。";
  if (match[1] === "confirm") {
    result = "無法驗證 Settle Up 的群組或權限，未送出。";
    const { guildId, requesterId } = draft.context;
    const settings = availableSettings(env);
    const access = createFeatureAccess(
      "settle_up_mcp",
      {
        ...draft.context,
        resolveRoleIds: async () =>
          (await resolveDriveRequester({ guildId, requesterId }, discord))
            .roleIds,
      },
      availability,
    );
    let dispatched = false;
    try {
      if (
        settings?.writeEnabled &&
        digest(settings) === draft.settingsHash &&
        (await access.allowed())
      ) {
        result = await withSettleUpMcp(
          settings,
          async (client) => {
            const roster = await findSettleUpTool(client, "get_group");
            const tool = await findSettleUpTool(client, draft.action);
            const group = await callSettleUpTool(
              client,
              roster,
              settings.groupId,
              {},
            );
            if (
              digest(group) !== draft.groupHash ||
              digest(tool.inputSchema) !== draft.toolHash
            )
              return "群組或工具資料已變更，請重新建立草稿。";
            if (!(await access.allowed()))
              return "此操作的權限已失效，未送出。";
            if (draft.usedBindings.size || draft.suggestedBindings.size) {
              const bindings = readSettleUpMemberMap(settings);
              const linked = new Set(Object.values(bindings));
              if (
                [...draft.usedBindings].some(
                  ([userId, memberId]) => bindings[userId] !== memberId,
                ) ||
                [...draft.suggestedBindings].some(
                  ([userId, memberId]) =>
                    bindings[userId] || linked.has(memberId),
                )
              )
                return "Discord 成員的分帳對應已變更，請重新建立草稿。";
            }
            dispatched = true;
            await callSettleUpTool(client, tool, settings.groupId, draft.args);
            return "Settle Up 已完成。";
          },
          request,
        );
      }
    } catch {
      if (dispatched)
        result =
          "無法確認 Settle Up 是否已完成。請先在 Settle Up 檢查，避免重複送出。";
    }
  }
  draft.state = "finished";
  await discord(
    `/channels/${draft.context.channelId}/messages/${draft.responseId}`,
    {
      method: "PATCH",
      body: confirmationMessage(`${draft.preview}\n\n**${result}**`),
    },
  );
  return true;
}
