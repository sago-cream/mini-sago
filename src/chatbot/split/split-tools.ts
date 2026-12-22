// JC Money tools for a Discord AI assistant. No dependencies. Needs Node 22.18+ or Bun.
//
// The model chooses a tool and its arguments. Everything that grants access or prevents mistakes stays here:
// the API key, who is acting, the Idempotency-Key, and the confirmation that a person must give before any write.
import definitions from "./tools.json" with { type: "json" };

type Json = Record<string, any>;
type Tool = {
  name: string;
  description: string;
  method: string;
  path: string;
  confirm: boolean;
  parameters: Json;
};
const tools = definitions as unknown as Tool[];

// Register these with the model. Rename `parameters` if your SDK expects another field.
export const toolDefinitions = tools.map(
  ({ name, description, parameters }) => ({ name, description, parameters }),
);

export type Pending = { id: string; summary: string; expiresAt: number };
// Send `result` to the model. When `pending` is present, show its summary to the person with confirm and cancel buttons.
export type ToolOutcome = { result: Json; pending?: Pending };
// Take both from the Discord event, such as message.id and message.author.id. Never from the model or message text.
export type Source = { eventId: string; userId: string };

type Entry = Pending & {
  source: Source;
  tool: Tool;
  args: Json;
  state: "waiting" | "sending" | "done";
  result?: Json;
};
type Options = {
  baseUrl: string;
  apiKey: string;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  now?: () => number;
  wait?: (ms: number) => Promise<unknown>;
};

const lifetime = 10 * 60000;
const failure = (code: string, message: string) => ({
  error: { code, message },
});
class ToolError extends Error {
  readonly result: Json;
  constructor(result: Json) {
    super(result.error.code);
    this.result = result;
  }
}
function need(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ToolError(failure("invalid_input", message));
}

// Catch bad arguments before asking the person, so that what they confirm can actually be saved.
function problems(schema: Json, value: any, path: string): string[] {
  const type = Array.isArray(value)
    ? "array"
    : Number.isInteger(value)
      ? "integer"
      : value === null
        ? "null"
        : typeof value;
  if (schema.type !== type) return [path + " 必須是 " + schema.type];
  if (schema.enum && !schema.enum.includes(value))
    return [path + " 不是可用的值"];
  if (schema.pattern && !new RegExp(schema.pattern).test(value))
    return [path + " 格式有誤"];
  if (type === "array")
    return value.length < (schema.minItems ?? 0)
      ? [path + " 不可為空"]
      : value.flatMap((item: any, i: number) =>
          problems(schema.items, item, path + "[" + i + "]"),
        );
  if (type !== "object") return [];
  return [
    ...(schema.required ?? [])
      .filter((key: string) => value[key] === undefined)
      .map((key: string) => "缺少 " + key),
    ...Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .flatMap((key) =>
        Object.hasOwn(schema.properties, key)
          ? problems(schema.properties[key], value[key], key)
          : ["不接受 " + key],
      ),
  ];
}

function cents(amount: string) {
  const [whole, fraction = ""] = amount.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}
const today = (now: number) =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Taipei" }).format(now);
const list = (items: string[]) =>
  items.slice(0, 15).join("、") +
  (items.length > 15 ? " 等 " + items.length + " 人" : "");

export class SplitTools {
  readonly #options: Required<Options>;
  readonly #entries = new Map<string, Entry>();

  constructor(options: Options) {
    const url = URL.canParse(options.baseUrl) ? new URL(options.baseUrl) : null;
    const local =
      url && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (
      !url ||
      !(url.protocol === "https:" || (local && url.protocol === "http:"))
    ) {
      throw new Error(
        "SPLIT_API_BASE_URL 必須是 HTTPS 網址，只有本機測試可用 HTTP。",
      );
    }
    if (!/^[\w-]{32,}$/.test(options.apiKey))
      throw new Error("SPLIT_API_KEY 未設定或格式有誤。");
    this.#options = {
      fetch: (input, init) => globalThis.fetch(input, init),
      now: Date.now,
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      ...options,
    };
  }

  static fromEnv(env: Record<string, string | undefined> = process.env) {
    return new SplitTools({
      baseUrl: env.SPLIT_API_BASE_URL?.trim() ?? "",
      apiKey: env.SPLIT_API_KEY?.trim() ?? "",
    });
  }

  // Create one session per Discord message or interaction.
  session(source: Source) {
    if (
      !/^\d{17,20}$/.test(source.userId) ||
      !/^\d{17,20}$/.test(source.eventId)
    ) {
      throw new Error("eventId 與 userId 必須是 Discord 事件提供的 ID 字串。");
    }
    let writes = 0;
    return async (name: string, args: Json): Promise<ToolOutcome> => {
      try {
        const tool = tools.find((t) => t.name === name);
        if (!tool) return { result: failure("unknown_tool", "沒有這個工具。") };
        const found = problems(tool.parameters, args, "參數");
        need(!found.length, found.join("；") + "。");
        if (!tool.confirm)
          return { result: await this.#send(tool, args, source.userId) };
        // The nth write of an event keeps its ID, so handling the same event again cannot record it twice.
        return await this.#prepare(
          tool,
          args,
          source,
          source.eventId + "-" + writes++,
        );
      } catch (error) {
        if (error instanceof ToolError) return { result: error.result };
        throw error;
      }
    };
  }

  // Call from the button handler with interaction.user.id. Pressing twice, or again after an error, is safe.
  async confirm(
    id: string,
    userId: string,
  ): Promise<{ ok: boolean; retry: boolean; result: Json }> {
    const entry = this.#owned(id, userId);
    if ("error" in entry) return { ok: false, retry: false, result: entry };
    if (entry.state === "done")
      return { ok: true, retry: false, result: entry.result! };
    if (entry.state === "sending")
      return {
        ok: false,
        retry: true,
        result: failure("in_progress", "正在處理，請稍候。"),
      };
    entry.state = "sending";
    const result = await this.#send(
      entry.tool,
      entry.args,
      userId,
      "discord-" + id,
    );
    entry.expiresAt = this.#options.now() + lifetime;
    if (!result.error) {
      Object.assign(entry, { state: "done", result });
      return { ok: true, retry: false, result };
    }
    // The write may have gone through even though no answer arrived. Keep the entry, so a retry reuses its key.
    const retry = [
      "conflict",
      "rate_limited",
      "discord_unavailable",
      "internal_error",
      "unreachable",
    ].includes(result.error.code);
    if (retry) entry.state = "waiting";
    else this.#entries.delete(id);
    return { ok: false, retry, result };
  }

  cancel(id: string, userId: string): { ok: boolean; result: Json } {
    const entry = this.#owned(id, userId);
    if ("error" in entry) return { ok: false, result: entry };
    if (entry.state !== "waiting")
      return {
        ok: false,
        result: failure("too_late", "這筆操作已送出，無法取消。"),
      };
    this.#entries.delete(id);
    return { ok: true, result: { status: "cancelled" } };
  }

  #owned(id: string, userId: string): Entry | { error: Json } {
    const entry = this.#entries.get(id);
    if (!entry || entry.expiresAt < this.#options.now())
      return failure("expired", "這個確認已失效，請重新提出。");
    if (entry.source.userId !== userId)
      return failure("not_yours", "只有提出這項操作的人能確認或取消。");
    return entry;
  }

  async #read(name: string, args: Json, userId: string) {
    const result = await this.#send(
      tools.find((t) => t.name === name)!,
      args,
      userId,
    );
    if (result.error) throw new ToolError(result);
    return result;
  }

  async #prepare(
    tool: Tool,
    input: Json,
    source: Source,
    id: string,
  ): Promise<ToolOutcome> {
    const now = this.#options.now();
    for (const [key, entry] of this.#entries)
      if (entry.expiresAt < now && entry.state !== "sending")
        this.#entries.delete(key);
    const existing = this.#entries.get(id);
    if (existing && existing.source.userId !== source.userId)
      throw new ToolError(
        failure("not_yours", "只有提出這項操作的人能確認或取消。"),
      );
    if (existing && existing.state !== "waiting") {
      return {
        result: {
          status: "already_submitted",
          message: "這則訊息的操作已送出，不會重複寫入。",
        },
      };
    }
    // An earlier prompt may still be on screen. Its button must save what that prompt says.
    if (existing) return { result: { status: "already_prepared" } };
    const { args, summary } = await this.#describe(tool, input, source.userId);
    // A replay may have prepared the same event while membership was loading.
    if (this.#entries.has(id))
      return { result: { status: "already_prepared" } };
    const entry: Entry = {
      id,
      summary,
      expiresAt: now + lifetime,
      source,
      tool,
      args,
      state: "waiting",
    };
    this.#entries.set(id, entry);
    return this.#ask(entry);
  }

  #ask({ id, summary, expiresAt }: Entry): ToolOutcome {
    return {
      pending: { id, summary, expiresAt },
      result: {
        status: "confirmation_required",
        summary,
        message:
          "尚未寫入。已請使用者按按鈕確認，請簡短告知，不要說已完成，也不要再次呼叫。",
      },
    };
  }

  // Fill in every default now, so the saved entry is exactly the one the person saw.
  async #describe(
    tool: Tool,
    input: Json,
    userId: string,
  ): Promise<{ args: Json; summary: string }> {
    const { groupId } = input;
    const [{ groups }, { members, actorId }] = await Promise.all([
      this.#read("listGroups", {}, userId),
      this.#read("listMembers", { groupId }, userId),
    ]);
    const group = groups.find((g: Json) => g.id === groupId);
    need(group, "找不到這個群組。");
    const nameOf = (id: string) => {
      const member = members.find((m: Json) => m.id === id);
      need(member, "群組裡沒有成員 " + id + "，請用 listMembers 重新確認。");
      return (
        member.displayName +
        (member.username ? "（@" + member.username + "）" : "（訪客）")
      );
    };
    const head = "群組：" + group.name;

    if (tool.name === "deleteExpense") {
      const expense = await this.#findExpense(groupId, input.id, userId);
      need(expense, "找不到這筆支出，請用 listExpenses 重新查詢。");
      need(expense.canDelete, "只有付款人、記錄者或群組建立者能刪除這筆支出。");
      return {
        args: input,
        summary: [
          "刪除支出（無法直接復原）",
          head,
          "項目：" + expense.title,
          "金額：" + expense.currency + " " + expense.amount,
          "日期：" + expense.date,
          "付款人：" + expense.payer.displayName,
        ].join("\n"),
      };
    }

    const args = {
      ...input,
      currency: input.currency ?? group.currency,
      date: input.date ?? today(this.#options.now()),
    } as Json;
    need(cents(args.amount) > 0, "金額必須大於 0。");
    const facts = [
      "金額：" + args.currency + " " + args.amount,
      "日期：" + args.date,
    ];
    if (tool.name === "createSettlement") {
      need(args.fromId !== args.toId, "還款人與收款人不能相同。");
      need(
        group.isOwner || [args.fromId, args.toId].includes(actorId),
        "只有還款雙方或群組建立者能記錄還款。",
      );
      return {
        args,
        summary: [
          "記錄還款",
          head,
          nameOf(args.fromId) + " 還給 " + nameOf(args.toId),
          ...facts,
        ].join("\n"),
      };
    }

    args.payerId ??= actorId;
    need(
      !args.shares || !args.participantIds,
      "participantIds 和 shares 只能擇一。",
    );
    if (!args.shares && !args.participantIds && members.length <= 100)
      args.participantIds = members.map((m: Json) => m.id);
    const people: string[] =
      args.shares?.map((s: Json) => s.memberId) ??
      args.participantIds ??
      members.map((m: Json) => m.id);
    need(new Set(people).size === people.length, "每位成員只能指定一次。");
    if (args.shares) {
      const total = args.shares.reduce(
        (sum: number, s: Json) => sum + cents(s.amount),
        0,
      );
      need(total === cents(args.amount), "每人金額的合計必須等於總金額。");
    }
    const split = args.shares
      ? "分攤：" +
        list(args.shares.map((s: Json) => nameOf(s.memberId) + " " + s.amount))
      : people.length + " 人均分：" + list(people.map(nameOf));
    return {
      args,
      summary: [
        "新增支出",
        head,
        "項目：" + args.title,
        ...facts,
        "付款人：" + nameOf(args.payerId),
        split,
      ].join("\n"),
    };
  }

  async #findExpense(groupId: string, id: string, userId: string) {
    for (let offset = 0; ; offset += 100) {
      const page = await this.#read(
        "listExpenses",
        { groupId, limit: 100, offset },
        userId,
      );
      const found = page.expenses.find((e: Json) => e.id === id);
      if (found || offset + 100 >= page.total) return found;
    }
  }

  // Never log the arguments of this function: headers contain the key.
  async #send(
    tool: Tool,
    args: Json,
    userId: string,
    idempotencyKey?: string,
  ): Promise<Json> {
    const { baseUrl, apiKey, fetch, wait } = this.#options;
    const query = { ...args };
    const url = new URL(
      tool.path.replace("{id}", () => {
        delete query.id;
        return encodeURIComponent(args.id);
      }),
      baseUrl,
    );
    if (tool.method !== "POST") {
      for (const [key, value] of Object.entries(query))
        if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      Authorization: "Bearer " + apiKey,
      "X-Discord-User-Id": userId,
      Accept: "application/json",
    };
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    if (tool.method === "POST") headers["Content-Type"] = "application/json";

    for (let attempt = 0; ; attempt++) {
      let result: Json | null = null;
      let status = 0;
      try {
        // Refuse redirects, so the key is only ever sent to the configured address.
        const res = await fetch(url, {
          method: tool.method,
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          body: tool.method === "POST" ? JSON.stringify(args) : undefined,
        });
        status = res.status;
        result = (await res.json()) as Json;
        // Never forward an echoed service credential to Discord or the model.
        if (JSON.stringify(result).includes(apiKey))
          return failure("invalid_response", "分帳服務回應異常，請先查帳。");
        if (res.ok) return result;
        if (status === 429 && result.error)
          result.error.retryAfterSeconds =
            Number(res.headers.get("Retry-After")) || 60;
      } catch {
        /* Network errors and answers that are not JSON are handled below. */
      }
      if ((status >= 500 || status === 0 || status === 409) && attempt < 2) {
        await wait(500 * 2 ** attempt);
        continue;
      }
      return result?.error
        ? result
        : failure("unreachable", "暫時無法連線到分帳服務，請稍後再試。");
    }
  }
}
