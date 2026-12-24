import { measuredFetch } from "../../observability/usage";
// Connects a Discord bot to JC Money's MCP endpoint. The key, the person and the confirmation token stay in the host.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

type Json = Record<string, any>;
export type Field = { name: string; label: string; maxLength: number };
// Show `summary` only to the person. `activity` is one line for everyone once it is saved, to put after the person's name.
export type Confirmation = {
  token: string;
  summary: string;
  activity?: string;
  expiresAt: number;
  form: Field[];
};
export type RemoteTool = Awaited<
  ReturnType<Client["listTools"]>
>["tools"][number];
type Options = {
  baseUrl: string;
  apiKey: string;
  fetch?: (url: string | URL, init?: RequestInit) => Promise<Response>;
  wait?: (ms: number) => Promise<unknown>;
};

const timeout = 15000;
const confirmationMeta = "jc-money/confirmation";
const requestMeta = "jc-money/request-id";
export const failure = (code: string, message: string) => ({
  error: { code, message },
});

export class SplitClient {
  readonly #options: Required<Options>;
  readonly #url: URL;
  #tools?: { at: number; list: RemoteTool[] };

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
    this.#url = new URL("/mcp", url);
    this.#options = {
      fetch: (input, init) => measuredFetch("Split")(input, init),
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      ...options,
    };
  }

  static fromEnv(env: Record<string, string | undefined> = process.env) {
    return new SplitClient({
      baseUrl: env.SPLIT_API_BASE_URL?.trim() ?? "",
      apiKey: env.SPLIT_API_KEY?.trim() ?? "",
    });
  }

  // The list is the same for everyone, so it is kept for a few minutes, and longer while the server cannot be reached.
  async tools() {
    if (!this.#tools || Date.now() - this.#tools.at > 5 * 60000) {
      let list = this.#tools?.list;
      try {
        // Every message waits for this, so give up early.
        list = (
          await this.#connected(undefined, (client) => client.listTools(), 5000)
        ).tools;
      } catch (error) {
        if (!list) throw error;
      }
      this.#tools = { at: Date.now(), list };
    }
    return this.#tools.list;
  }

  // A read answers at once. A write only answers with a confirmation: show its summary to the person, and keep its token.
  // Take userId and requestId from the Discord event, never from the model. One requestId can be saved only once.
  async call(
    name: string,
    args: Json,
    userId: string,
    requestId?: string,
  ): Promise<{ result: Json; confirmation?: Confirmation }> {
    const { result, meta } = await this.#call(
      name,
      args,
      userId,
      requestId && { [requestMeta]: requestId },
    );
    return {
      result,
      ...(meta?.token && { confirmation: meta as Confirmation }),
    };
  }

  // Call when the person presses the button. Safe to repeat with the same token, even when an answer was lost.
  async confirm(
    token: string,
    userId: string,
    answers: Record<string, string> = {},
  ): Promise<{ ok: boolean; retry: boolean; result: Json }> {
    const { result, meta } = await this.#call(
      "confirmWrite",
      { token, answers },
      userId,
    );
    return {
      ok: meta?.ok === true,
      retry: meta ? meta.retry === true : result.error?.code === "unreachable",
      result,
    };
  }

  async #call(
    name: string,
    args: Json,
    userId: string,
    _meta?: Json | "",
  ): Promise<{ result: Json; meta?: Json }> {
    if (!/^\d{17,20}$/.test(userId))
      throw new Error("userId 必須是 Discord 事件提供的 ID 字串。");
    for (let attempt = 0; ; attempt++) {
      try {
        const answer = await this.#connected(userId, (client) =>
          client.callTool(
            { name, arguments: args, ...(_meta && { _meta }) },
            undefined,
            { timeout },
          ),
        );
        // Never forward an echoed service credential to Discord or the model.
        if (JSON.stringify(answer).includes(this.#options.apiKey))
          return {
            result: failure("invalid_response", "分帳服務回應異常，請先查帳。"),
          };
        return {
          result:
            (answer.structuredContent as Json) ??
            failure("invalid_response", "分帳服務回應異常，請先查帳。"),
          meta: answer._meta?.[confirmationMeta] as Json | undefined,
        };
      } catch {
        // The error may quote the response, so only this fixed message goes further.
        if (attempt === 2)
          return {
            result: failure(
              "unreachable",
              "暫時無法使用分帳服務，請稍後再試。",
            ),
          };
        await this.#options.wait(500 * 2 ** attempt);
      }
    }
  }

  async #connected<T>(
    userId: string | undefined,
    run: (client: Client) => Promise<T>,
    limit = timeout,
  ) {
    const { apiKey, fetch } = this.#options;
    const client = new Client({ name: "minisago-discord", version: "1" });
    const transport = new StreamableHTTPClientTransport(this.#url, {
      requestInit: {
        headers: {
          Authorization: "Bearer " + apiKey,
          ...(userId && { "X-Discord-User-Id": userId }),
        },
      },
      // Refuse redirects, so the key is only ever sent to the configured address.
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          redirect: "error",
          signal: AbortSignal.any([
            AbortSignal.timeout(limit),
            ...(init?.signal ? [init.signal] : []),
          ]),
        }),
    });
    try {
      await client.connect(transport, { timeout: limit });
      return await run(client);
    } finally {
      await client.close().catch(() => {});
    }
  }
}
