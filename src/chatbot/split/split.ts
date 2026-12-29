import { z } from "zod";
import type { DiscordRequest } from "../chatbot-context";
import type { DiscordApplicationCommandInteraction } from "../../discord/interactions";
import { SplitClient, failure, type Field } from "./client";
import { claimRemoteTool } from "../../discord/features";

type Context = {
  eventId: string;
  userId: string;
  guildId: string;
  channelId: string;
  allowed: () => Promise<boolean>;
};
type Draft = Context & {
  id: string;
  // Signed by JC Money. Never give it to the model or Discord.
  confirmation: string;
  summary: string;
  // One line for the channel once the write is saved.
  activity: string;
  // The channel message that opens the private draft.
  promptId: string;
  form: Field[];
  busy: boolean;
  expires: number;
};
export type SplitHandlers = {
  schemas: {
    name: string;
    description?: string;
    inputSchema: z.ZodObject;
    read: boolean;
  }[];
  call: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
};

// Only the requester sees this form. Its answers go straight to JC Money.
function privateForm(token: string, fields: Field[]) {
  return {
    custom_id: `split:form:${token}`,
    title: "JC Money",
    components: fields.map(({ name, label, maxLength }) => ({
      type: 18,
      label,
      component: {
        type: 4,
        custom_id: name,
        style: 1,
        required: true,
        max_length: maxLength,
      },
    })),
  };
}

const escapeMarkdown = (text: string) =>
  text.replace(/[\\*_`~|<>[\]#]/g, "\\$&");

const button = (action: string, token: string, label: string, style = 2) => ({
  type: 2,
  style,
  label,
  custom_id: `split:${action}:${token}`,
});

const promptPath = ({ channelId, promptId }: Draft) =>
  `/channels/${channelId}/messages/${promptId}`;

function submittedAnswers(interaction: DiscordApplicationCommandInteraction) {
  return Object.fromEntries(
    (interaction.data?.components ?? []).flatMap(({ component }) =>
      component?.custom_id && component.value
        ? [[component.custom_id, component.value]]
        : [],
    ),
  );
}

export class SplitBridge {
  private drafts = new Map<string, Draft>();
  // One entry per write of a Discord message, so handling a message again cannot show or save it twice.
  private writes = new Map<
    string,
    { userId: string; submitted: boolean; expires: number }
  >();
  constructor(private client: SplitClient) {}

  private async schemas(): Promise<SplitHandlers["schemas"]> {
    const tools = await this.client.tools();
    return tools.flatMap(({ name, description, inputSchema, annotations }) => {
      // Leave out only the tool that cannot be offered, so a new one never disables the others.
      try {
        const schema = z.fromJSONSchema(
          inputSchema as Parameters<typeof z.fromJSONSchema>[0],
        );
        if (!(schema instanceof z.ZodObject) || !claimRemoteTool(name, "split"))
          throw Error("Unusable split tool");
        return [
          {
            name,
            description,
            inputSchema: schema.strict(),
            read: annotations?.readOnlyHint === true,
          },
        ];
      } catch {
        console.warn(
          "Skipped a split tool with an unsupported schema or a name already in use.",
        );
        return [];
      }
    });
  }

  // Undefined while JC Money is unreachable, so the rest of the chat keeps working.
  async bind(
    context: Context,
    discord: DiscordRequest,
  ): Promise<SplitHandlers | undefined> {
    let schemas: SplitHandlers["schemas"];
    try {
      schemas = await this.schemas();
    } catch {
      console.warn(
        "Split tools unavailable. Check the JC Money connection and its tool list.",
      );
      return;
    }
    let writes = 0;
    return {
      schemas,
      call: async (name, args) => {
        const tool = schemas.find((schema) => schema.name === name);
        if (!tool) return failure("unknown_tool", "沒有這個工具。");
        if (tool.read)
          return (await this.client.call(name, args, context.userId)).result;
        return this.prepare(
          name,
          args,
          `${context.eventId}-${writes++}`,
          context,
          discord,
        );
      },
    };
  }

  private async prepare(
    name: string,
    args: Record<string, unknown>,
    id: string,
    context: Context,
    discord: DiscordRequest,
  ) {
    const now = Date.now();
    for (const [key, write] of this.writes)
      if (write.expires <= now) this.writes.delete(key);
    const existing = this.writes.get(id);
    if (existing && existing.userId !== context.userId)
      return failure("not_yours", "只有提出這項操作的人能確認或取消。");
    if (existing)
      return existing.submitted
        ? {
            status: "already_submitted",
            message: "這則訊息的操作已送出，不會重複寫入。",
          }
        : {
            status: "already_prepared",
            message: "這則訊息的確認按鈕已經顯示，請使用者按原本的按鈕。",
          };
    const write = {
      userId: context.userId,
      submitted: false,
      expires: now + 10 * 60_000,
    };
    this.writes.set(id, write);
    let shown = false;
    let token: string | undefined;
    try {
      const { result, confirmation } = await this.client.call(
        name,
        args,
        context.userId,
        id,
      );
      if (!confirmation) return result;
      const summary = escapeMarkdown(confirmation.summary);
      const activity = escapeMarkdown(
        confirmation.activity || confirmation.summary.split("\n")[0]!,
      );
      const ttl = confirmation.expiresAt - Date.now();
      if (
        ttl <= 0 ||
        !confirmation.summary ||
        summary.length > 1900 ||
        activity.length > 1900 ||
        !(await context.allowed())
      )
        return { status: "cancelled" };
      token = crypto.randomUUID();
      write.expires = confirmation.expiresAt;
      const draft: Draft = {
        ...context,
        id,
        confirmation: confirmation.token,
        summary,
        activity,
        promptId: "",
        form: confirmation.form,
        busy: false,
        expires: confirmation.expiresAt,
      };
      const opened = token;
      this.drafts.set(opened, draft);
      // Discord can only show something to one person after that person presses a button.
      const prompt = await discord<{ id: string }>(
        `/channels/${context.channelId}/messages`,
        {
          method: "POST",
          body: {
            content: `<@${context.userId}> 的分帳操作等待本人確認`,
            allowed_mentions: { parse: [] },
            message_reference: { message_id: context.eventId },
            components: [
              {
                type: 1,
                components: [button("open", opened, "查看並確認", 1)],
              },
            ],
          },
        },
      );
      draft.promptId = prompt.id;
      shown = true;
      setTimeout(() => {
        if (this.drafts.get(opened) !== draft || draft.busy) return;
        this.drafts.delete(opened);
        void this.removePrompt(draft, discord);
      }, ttl).unref();
      return {
        status: "awaiting_confirmation",
        replyDelivered: true,
        detail:
          "Nothing is saved yet. The host shows the draft only to the requester and announces the action in the channel once it is saved. This is the complete reply: return reply:null and reaction:null unless other parts of the request need an answer. Do not mention the button, repeat the draft or call this tool again.",
      };
    } finally {
      if (!shown) {
        this.writes.delete(id);
        if (token) this.drafts.delete(token);
      }
    }
  }

  // The channel keeps finished actions only. A leftover prompt is harmless, so failing to remove it changes nothing.
  private async removePrompt(draft: Draft, discord: DiscordRequest) {
    await discord(promptPath(draft), { method: "DELETE" }).catch(() => {});
  }

  async handle(
    interaction: DiscordApplicationCommandInteraction,
    discord: DiscordRequest,
  ) {
    const match = /^split:(open|confirm|cancel|form):([a-f0-9-]{36})$/.exec(
      interaction.data?.custom_id ?? "",
    );
    if (!match || interaction.type !== (match[1] === "form" ? 5 : 3))
      return false;
    const [, action, token] = match;
    const draft = this.drafts.get(token);
    const user = interaction.member?.user?.id;
    const callback = (body: unknown) =>
      discord(`/interactions/${interaction.id}/${interaction.token}/callback`, {
        method: "POST",
        authenticated: false,
        body,
      });
    if (
      !draft ||
      draft.expires <= Date.now() ||
      draft.busy ||
      user !== draft.userId ||
      interaction.guild_id !== draft.guildId ||
      interaction.channel_id !== draft.channelId
    ) {
      await callback({
        type: 4,
        data: {
          flags: 64,
          content: "這筆分帳僅限本人操作，且須仍在等待確認。",
        },
      });
      return true;
    }
    if (action === "open") {
      await callback({
        type: 4,
        data: {
          flags: 64,
          content: draft.summary,
          allowed_mentions: { parse: [] },
          components: [
            {
              type: 1,
              components: [
                button("confirm", token, "確認", 1),
                button("cancel", token, "取消"),
              ],
            },
          ],
        },
      });
      return true;
    }
    if (action === "confirm" && draft.form.length) {
      // Discord only accepts a form as the first response.
      await callback({ type: 9, data: privateForm(token, draft.form) });
      return true;
    }
    draft.busy = true;
    let content = "操作結果不明，請先查帳，勿重複送出。";
    let retry = false;
    let saved = false;
    try {
      try {
        await callback({ type: 6 });
      } catch {
        // No confirmation was submitted. Keep the same prompt for a new click.
        if (Date.now() < draft.expires) {
          retry = true;
          return true;
        }
        await this.removePrompt(draft, discord);
        return true;
      }
      if (action === "cancel") {
        // A write that was sent may have been saved even though its answer was lost.
        const write = this.writes.get(draft.id);
        if (write?.submitted) content = "無法取消，請先查帳。";
        else {
          this.writes.delete(draft.id);
          content = "分帳操作已取消。";
        }
      } else if (!(await draft.allowed()) || Date.now() >= draft.expires) {
        this.writes.delete(draft.id);
        content = "權限不足或確認已逾時，未送出。";
      } else {
        const write = this.writes.get(draft.id);
        if (write) write.submitted = true;
        const response = await this.client.confirm(
          draft.confirmation,
          user,
          submittedAnswers(interaction),
        );
        const wrongSecret = response.result.error?.code === "wrong_secret";
        saved = response.ok;
        retry = !response.ok && response.retry && Date.now() < draft.expires;
        if (write && wrongSecret) write.submitted = false;
        else if (!response.ok && !retry) this.writes.delete(draft.id);
        content = response.ok
          ? "分帳操作已完成。"
          : wrongSecret && retry
            ? "驗證秘密錯誤，可用原按鈕重填。"
            : retry
              ? "暫時無法完成，可用原按鈕重試。"
              : draft.form.length
                ? "帳號未連結。請確認名稱，以及帳號是否已連結其他 Discord。"
                : "分帳操作未完成，請先查帳。";
      }
    } catch {
      // Never replay an uncertain write or forward an upstream error.
    } finally {
      if (retry) draft.busy = false;
      else this.drafts.delete(token);
    }
    if (saved)
      await discord(promptPath(draft), {
        method: "PATCH",
        body: {
          content: `<@${user}> ${draft.activity}`,
          allowed_mentions: { parse: [] },
          components: [],
        },
      }).catch(() => {});
    else if (!retry) await this.removePrompt(draft, discord);
    await discord(
      `/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`,
      {
        method: "PATCH",
        authenticated: false,
        body: retry
          ? {
              content: draft.summary + "\n" + content,
              allowed_mentions: { parse: [] },
            }
          : { content, components: [] },
      },
    );
    return true;
  }
}

export function loadSplit(env: NodeJS.ProcessEnv) {
  if (!env.SPLIT_API_KEY?.trim() || !env.SPLIT_API_BASE_URL?.trim()) return;
  try {
    return new SplitBridge(SplitClient.fromEnv(env));
  } catch {
    console.warn("Split tools disabled. Check the host configuration.");
    return;
  }
}
export const splitBridge = loadSplit(process.env);
