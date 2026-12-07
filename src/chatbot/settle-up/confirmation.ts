import { ZodError } from "zod";
import { createHash } from "node:crypto";
import {
  createFeatureAccess,
  type FeatureAccessContext,
} from "../../discord/feature-access";
import type { FeatureAvailabilityStore } from "../../discord/feature-availability";
import type { DiscordRequest } from "../../discord/api/request";
import type { DiscordApplicationCommandInteraction } from "../../discord/interactions";
import { resolveDriveRequester } from "../drive/drive-discord-access";
import {
  buildTransaction,
  createSettleUpClient,
  settleUpSettings,
  type SettleUpToolName,
  type Transaction,
} from "./settle-up";

type Context = FeatureAccessContext & {
  guildId: string;
  channelId: string;
  requesterId: string;
  messageId: string;
};
type Draft = {
  id: string;
  context: Context;
  groupId: string;
  database: string;
  accountBinding: string;
  rosterBinding: string;
  tx: Transaction;
  preview: string;
  expires: number;
  state: "posting" | "pending" | "saving" | "finished";
  responseId?: string;
};
const drafts = new Map<string, Draft>();
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const escape = (value: string) =>
  value.replace(/[\r\n]/gu, " ").replace(/([\\`*_~|<>])/gu, "\\$1");
function prune() {
  for (const [id, draft] of drafts)
    if (
      draft.expires <= Date.now() &&
      draft.state !== "saving" &&
      draft.state !== "posting"
    )
      drafts.delete(id);
}
function binding(
  group: { name: string; convertedToCurrency: string },
  members: Record<string, { name: string; active: boolean }>,
  tx: Transaction,
) {
  const ids = [
    ...new Set(
      [...tx.whoPaid, ...tx.items.flatMap((item) => item.forWhom)].map(
        (s) => s.memberId,
      ),
    ),
  ].sort();
  return hash([group, ids.map((id) => [id, members[id]])]);
}
function preview(
  group: string,
  members: Record<string, { name: string }>,
  tx: Transaction,
) {
  const shares = (entries: Transaction["whoPaid"]) =>
    entries
      .map((s) => `${escape(members[s.memberId]!.name)} (${s.weight})`)
      .join("、");
  const type =
    tx.type === "transfer"
      ? "轉帳"
      : tx.items[0]!.amount.startsWith("-")
        ? "收入"
        : "支出";
  return [
    `**Settle Up · ${escape(group)} · ${type}**`,
    `用途：${escape(tx.purpose)}`,
    `時間：<t:${Math.floor(tx.dateTime / 1000)}:f>`,
    `${type === "收入" ? "收款人" : "付款人"}（比例）：${shares(tx.whoPaid)}`,
    ...tx.items.map(
      (item, i) =>
        `${i + 1}. ${tx.currencyCode} ${item.amount} → ${shares(item.forWhom)}`,
    ),
    ...(tx.exchangeRates
      ? Object.entries(tx.exchangeRates).map(
          ([code, rate]) => `匯率：1 ${code} = ${rate} ${tx.currencyCode}`,
        )
      : []),
    ...(tx.category ? [`分類：${escape(tx.category)}`] : []),
    "括號內為分帳權重。確認後才會記帳。",
  ].join("\n");
}
function message(draft: Draft) {
  return {
    content: draft.preview,
    allowed_mentions: { parse: [] },
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3,
            label: "確認記帳",
            custom_id: `settleup:confirm:${draft.id}`,
          },
          {
            type: 2,
            style: 2,
            label: "取消",
            custom_id: `settleup:cancel:${draft.id}`,
          },
        ],
      },
    ],
  };
}
export function createSettleUpHandler(
  env: NodeJS.ProcessEnv,
  context: FeatureAccessContext & { messageId?: string },
  discord: DiscordRequest,
  availability?: Pick<FeatureAvailabilityStore, "isEnabled">,
  request: typeof fetch = fetch,
) {
  const settings = settleUpSettings(env);
  const access = createFeatureAccess("settle_up", context, availability);
  if (
    !settings ||
    !context.guildId ||
    !context.channelId ||
    !context.requesterId ||
    !context.messageId ||
    !access.available()
  )
    return undefined;
  const scope = context as Context;
  const client = createSettleUpClient(settings, request);
  return {
    async call(
      name: SettleUpToolName,
      raw: unknown,
    ): Promise<Record<string, unknown>> {
      if (!(await access.allowed())) return { status: "forbidden" };
      try {
        if (name === "read_settle_up_group") {
          const result = await client.read();
          return (await access.allowed()) ? result : { status: "forbidden" };
        }
        prune();
        const { group, members } = await client.roster();
        const tx = buildTransaction(raw, group, members);
        const id = hash([
          scope.guildId,
          scope.channelId,
          scope.requesterId,
          scope.messageId,
          settings.database,
          settings.groupId,
          raw,
        ]).slice(0, 40);
        const text = preview(group.name, members, tx);
        if (text.length > 1800)
          return {
            status: "unavailable",
            error:
              "The transaction preview is too long. Use fewer items or participants.",
          };
        if (!(await access.allowed())) return { status: "forbidden" };
        // Reserve synchronously after the last asynchronous access check.
        if (drafts.has(id))
          return {
            status: "already_prepared",
            detail: "This transaction already has a confirmation preview.",
          };
        if (
          drafts.size >= 200 ||
          [...drafts.values()].filter(
            (d) =>
              d.context.requesterId === scope.requesterId &&
              d.state !== "finished",
          ).length >= 10
        )
          return { status: "unavailable", error: "Too many pending previews." };
        const draft: Draft = {
          id,
          context: scope,
          groupId: settings.groupId,
          database: settings.database,
          accountBinding: hash(settings.email),
          rosterBinding: binding(group, members, tx),
          tx,
          preview: text,
          expires: Date.now() + 15 * 60000,
          state: "posting",
        };
        drafts.set(id, draft);
        try {
          const response = await discord<{ id: string }>(
            `/channels/${scope.channelId}/messages`,
            { method: "POST", body: message(draft) },
          );
          draft.responseId = response.id;
          draft.state = "pending";
        } catch {
          drafts.delete(id);
          return {
            status: "unavailable",
            error:
              "Could not deliver confirmation; no transaction was created.",
          };
        }
        return {
          status: "awaiting_confirmation",
          detail:
            "Confirmation buttons were posted to Discord. No transaction has been created. Tell the requester to review the preview and confirm.",
        };
      } catch (error) {
        return {
          status: "unavailable",
          error:
            error instanceof ZodError
              ? "Invalid transaction details."
              : error instanceof Error &&
                  /^(Select active|Each split|Exact shares|Percentages|Supply a positive|Item amounts|A transfer|Choose an existing)/u.test(
                    error.message,
                  )
                ? error.message
                : "Could not access Settle Up. Check the group, credentials and transaction details.",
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
  availability?: Pick<FeatureAvailabilityStore, "isEnabled">,
  request: typeof fetch = fetch,
) {
  const match =
    interaction.type === 3 &&
    /^settleup:(confirm|cancel):([a-f0-9]{40})$/u.exec(
      interaction.data?.custom_id ?? "",
    );
  if (!match) return false;
  const callback = (type: number, data?: unknown) =>
    discord(`/interactions/${interaction.id}/${interaction.token}/callback`, {
      method: "POST",
      authenticated: false,
      body: { type, ...(data ? { data } : {}) },
    });
  const notice = (content: string) =>
    callback(4, { content, flags: 64, allowed_mentions: { parse: [] } });
  prune();
  const draft = drafts.get(match[2]!);
  if (
    !draft ||
    draft.context.guildId !== interaction.guild_id ||
    draft.context.channelId !== interaction.channel_id ||
    draft.context.requesterId !== interaction.member?.user?.id ||
    draft.state !== "pending"
  ) {
    await notice("這個草稿已失效、正在處理，或不屬於你。");
    return true;
  }
  draft.state = "saving";
  try {
    await callback(6);
  } catch {
    draft.state = "pending";
    return true;
  }
  let result = "已取消，未記帳。";
  if (match[1] === "confirm") {
    const settings = settleUpSettings(env);
    const access = createFeatureAccess(
      "settle_up",
      {
        ...draft.context,
        roleIds: interaction.member?.roles,
        resolveRoleIds: async () =>
          (
            await resolveDriveRequester(
              {
                guildId: draft.context.guildId,
                requesterId: draft.context.requesterId,
              },
              discord,
            )
          ).roleIds,
      },
      availability,
    );
    result = "無法確認權限或群組設定，未記帳。";
    try {
      if (
        settings &&
        settings.groupId === draft.groupId &&
        settings.database === draft.database &&
        hash(settings.email) === draft.accountBinding &&
        (await access.allowed())
      ) {
        const client = createSettleUpClient(settings, request);
        const { group, members } = await client.roster();
        if (binding(group, members, draft.tx) !== draft.rosterBinding) {
          result = "群組或成員資料已變更，請重新建立草稿。";
        } else if (await access.allowed()) {
          const saved = await client.save(draft.id, draft.tx, access.allowed);
          if (saved.status === "uncertain")
            result = `無法確認是否已記帳。請先在 Settle Up 檢查交易 ${draft.id}，不要重複送出。`;
          else if (saved.status === "complete")
            result = `已記帳 · 交易 ID：${draft.id}`;
          else result = "沒有記帳權限，未記帳。";
        }
      }
    } catch {
      // No transaction write is attempted if roster or permission checks fail.
    }
  }
  draft.state = "finished";
  await discord(
    `/channels/${draft.context.channelId}/messages/${draft.responseId}`,
    {
      method: "PATCH",
      body: {
        content: `${draft.preview}\n\n**${result}**`,
        components: [],
        allowed_mentions: { parse: [] },
      },
    },
  );
  return true;
}
