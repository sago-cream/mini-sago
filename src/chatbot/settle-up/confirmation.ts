import { createHash } from "node:crypto";
import { z } from "zod";
import {
  createFeatureAccess,
  type FeatureAccessContext,
} from "../../discord/feature-access";
import type { FeatureAvailabilityStore } from "../../discord/feature-availability";
import type { DiscordRequest } from "../../discord/api/request";
import type { DiscordApplicationCommandInteraction } from "../../discord/interactions";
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
import { settleUpGuildIds, settleUpMcpSettings } from "./settings";

export const settleUpSchemas = {
  read_settle_up: z
    .object({
      action: z.enum(["describe_tools", ...settleUpReadTools]),
      arguments: z.record(z.string(), z.json()).optional(),
    })
    .strict(),
  prepare_settle_up_write: z
    .object({
      action: z.enum(settleUpWriteTools),
      arguments: z.record(z.string(), z.json()),
    })
    .strict(),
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
const writeLabels: Record<SettleUpWriteTool, string> = {
  add_expense: "新增支出",
  add_transfer: "記錄轉帳",
  add_member: "新增成員",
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

function availableSettings(env: NodeJS.ProcessEnv, guildId: string) {
  const settings = settleUpMcpSettings(env);
  if (!settings?.groupId || !settleUpGuildIds(env).includes(guildId))
    return undefined;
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
  const settings = availableSettings(env, guildId);
  const access = createFeatureAccess("settle_up_mcp", context, availability);
  if (!settings || !access.available()) return undefined;
  const scope = { ...context, guildId, channelId, requesterId, messageId };

  return {
    writeEnabled: settings.writeEnabled,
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
      const args = raw.arguments;
      const details = JSON.stringify(args, null, 2).replaceAll("`", "\\u0060");
      const preview = [
        `**Settle Up · ${writeLabels[raw.action]}**`,
        "請檢查下列資料，確認後才會送出。",
        "```json",
        details,
        "```",
      ].join("\n");
      if (preview.length > 1700)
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
        const { groupHash, toolHash } = await withSettleUpMcp(
          settings,
          async (client) => {
            const tool = await findSettleUpTool(client, raw.action);
            bindSettleUpGroup(tool, settings.groupId, args);
            const roster = await findSettleUpTool(client, "get_group");
            const group = await callSettleUpTool(
              client,
              roster,
              settings.groupId,
              {},
            );
            return {
              groupHash: digest(group),
              toolHash: digest(tool.inputSchema),
            };
          },
          request,
        );
        if (!(await access.allowed())) return { status: "forbidden" };
        if (drafts.has(id)) return { status: "already_prepared" };
        if (drafts.size >= 200)
          return {
            status: "unavailable",
            detail: "Too many confirmation drafts.",
          };
        const draft: Draft = {
          context: scope,
          settingsHash,
          groupHash,
          toolHash,
          action: raw.action,
          args,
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
    const settings = availableSettings(env, guildId);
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
