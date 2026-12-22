import { z } from "zod";
import type { DiscordRequest } from "../chatbot-context";
import type { DiscordApplicationCommandInteraction } from "../../discord/interactions";
import { SplitTools, type Source, toolDefinitions } from "./split-tools";
import tools from "./tools.json";

type Context = Source & {
  guildId: string;
  channelId: string;
  allowed: () => Promise<boolean>;
};
type Draft = Context & {
  summary: string;
  id: string;
  busy: boolean;
  expires: number;
};

const schemas = toolDefinitions.map(({ name, description, parameters }, i) => {
  const schema = z.fromJSONSchema(parameters);
  if (!(schema instanceof z.ZodObject))
    throw Error("Expected split arguments object");
  return {
    name,
    description,
    inputSchema: schema.strict(),
    read: !tools[i]!.confirm,
  };
});

export class SplitBridge {
  private drafts = new Map<string, Draft>();
  constructor(private client: SplitTools) {}
  bind(context: Context, discord: DiscordRequest) {
    const call = this.client.session({
      eventId: context.eventId,
      userId: context.userId,
    });
    return {
      schemas,
      call: async (name: string, args: Record<string, unknown>) => {
        const { pending, result } = await call(name, args);
        if (!pending) return result;
        const summary = pending.summary.replace(/[\\*_`~|<>[\]#]/g, "\\$&");
        if (
          pending.expiresAt <= Date.now() ||
          !pending.summary ||
          summary.length > 1900 ||
          !(await context.allowed())
        ) {
          this.client.cancel(pending.id, context.userId);
          return { status: "cancelled" };
        }
        const token = crypto.randomUUID();
        const ttl = pending.expiresAt - Date.now();
        this.drafts.set(token, {
          ...context,
          summary,
          id: pending.id,
          busy: false,
          expires: pending.expiresAt,
        });
        setTimeout(() => this.drafts.delete(token), ttl).unref();
        try {
          await discord(`/channels/${context.channelId}/messages`, {
            method: "POST",
            body: {
              content: summary,
              allowed_mentions: { parse: [] },
              message_reference: { message_id: context.eventId },
              components: [
                {
                  type: 1,
                  components: ["confirm", "cancel"].map((action, i) => ({
                    type: 2,
                    style: i ? 2 : 1,
                    label: i ? "取消" : "確認",
                    custom_id: `split:${action}:${token}`,
                  })),
                },
              ],
            },
          });
        } catch (error) {
          this.drafts.delete(token);
          this.client.cancel(pending.id, context.userId);
          throw error;
        }
        return result;
      },
    };
  }

  async handle(
    interaction: DiscordApplicationCommandInteraction,
    discord: DiscordRequest,
  ) {
    const match =
      interaction.type === 3 &&
      /^split:(confirm|cancel):([a-f0-9-]{36})$/.exec(
        interaction.data?.custom_id ?? "",
      );
    if (!match) return false;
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
    draft.busy = true;
    let content = "操作結果不明，請先查帳，勿重複送出。";
    let retry = false;
    try {
      await callback({ type: 6 });
      if (action === "cancel") {
        content = this.client.cancel(draft.id, user).ok
          ? "分帳操作已取消。"
          : "無法取消，請先查帳。";
      } else if (!(await draft.allowed()) || Date.now() >= draft.expires) {
        this.client.cancel(draft.id, user);
        content = "權限不足或確認已逾時，未送出。";
      } else {
        const response = await this.client.confirm(draft.id, user);
        retry = !response.ok && response.retry;
        content = response.ok
          ? "分帳操作已完成。"
          : retry
            ? "暫時無法完成，可用原按鈕重試。"
            : "分帳操作未完成，請先查帳。";
      }
    } catch {
      // Never replay an uncertain write or forward an upstream error.
    } finally {
      if (retry) draft.busy = false;
      else this.drafts.delete(token);
    }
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
    return new SplitBridge(SplitTools.fromEnv(env));
  } catch {
    console.warn("Split tools disabled. Check the host configuration.");
    return;
  }
}
export const splitBridge = loadSplit(process.env);
