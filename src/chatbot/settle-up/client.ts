import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { FileMcpOAuthProvider } from "../mcp-oauth";
import type { SettleUpMcpSettings } from "./settings";

export const settleUpReadTools = [
  "get_group",
  "get_debts",
  "list_transactions",
] as const;
export const settleUpWriteTools = [
  "add_expense",
  "add_transfer",
  "add_member",
] as const;
export type SettleUpReadTool = (typeof settleUpReadTools)[number];
export type SettleUpWriteTool = (typeof settleUpWriteTools)[number];
type GroupTool = SettleUpReadTool | SettleUpWriteTool;

const timeout = 20_000;
export const settleUpRedirect = "http://127.0.0.1:38472/callback";

export function settleUpOAuth(
  settings: SettleUpMcpSettings,
  authorize?: (url: URL) => void,
) {
  return new FileMcpOAuthProvider(
    settings,
    {
      name: "MiniSago Discord Settle Up",
      label: "Settle Up",
      login: "bun run settle-up:login",
      scope: settings.writeEnabled
        ? "settleup.read settleup.write"
        : "settleup.read",
      refresh: true,
    },
    authorize,
    settleUpRedirect,
  );
}

// Settle Up rotates its refresh token. Keep calls for a grant sequential within the host process.
const requests = new Map<string, Promise<unknown>>();
function serialized<T>(path: string, run: () => Promise<T>): Promise<T> {
  const request = (requests.get(path) ?? Promise.resolve())
    .catch(() => {})
    .then(run);
  requests.set(path, request);
  return request.finally(() => {
    if (requests.get(path) === request) requests.delete(path);
  });
}

export async function withSettleUpMcp<T>(
  settings: SettleUpMcpSettings,
  run: (client: Client) => Promise<T>,
  request: typeof fetch = fetch,
) {
  return serialized(settings.credentialsPath, async () => {
    const provider = settleUpOAuth(settings);
    if (!provider.tokens())
      throw new Error("Settle Up is awaiting authorization.");
    const client = new Client({ name: "minisago-discord", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(settings.url), {
      authProvider: provider,
      fetch: (input, init) =>
        request(input, {
          ...init,
          signal: AbortSignal.any([
            AbortSignal.timeout(timeout),
            ...(init?.signal ? [init.signal] : []),
          ]),
        }),
    });
    try {
      await client.connect(transport, { timeout });
      return await run(client);
    } finally {
      await client.close().catch(() => {});
    }
  });
}

type RemoteTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

export async function findSettleUpTool(client: Client, name: GroupTool) {
  const { tools } = await client.listTools(undefined, { timeout });
  const tool = tools.find((item) => item.name === name);
  if (!tool)
    throw new Error("The Settle Up grant does not expose this action.");
  return tool;
}

export function bindSettleUpGroup(
  tool: RemoteTool,
  groupId: string,
  input: Record<string, unknown>,
) {
  const properties = tool.inputSchema.properties ?? {};
  const groupFields = Object.keys(properties).filter((property) =>
    /^group_?id$/iu.test(property),
  );
  const groupField = groupFields[0];
  if (!groupField || groupFields.length !== 1)
    throw new Error("The Settle Up tool has no supported group field.");
  if (
    Object.keys(input).some(
      (key) => /^group_?id$/iu.test(key) || !Object.hasOwn(properties, key),
    )
  )
    throw new Error(
      "Use the action's documented fields. The group is set by the host.",
    );
  if (
    tool.inputSchema.required?.some(
      (key) => key !== groupField && !Object.hasOwn(input, key),
    )
  )
    throw new Error("A required Settle Up action field is missing.");
  return { ...input, [groupField]: groupId };
}

export function settleUpToolShape(tool: RemoteTool) {
  const { properties = {}, required = [] } = tool.inputSchema;
  return {
    name: tool.name,
    description: tool.description,
    properties: Object.fromEntries(
      Object.entries(properties).filter(([key]) => !/^group_?id$/iu.test(key)),
    ),
    required: required.filter((key) => !/^group_?id$/iu.test(key)),
  };
}

export async function callSettleUpTool(
  client: Client,
  tool: RemoteTool,
  groupId: string,
  input: Record<string, unknown>,
) {
  const args = bindSettleUpGroup(tool, groupId, input);
  const result = await client.callTool(
    { name: tool.name, arguments: args },
    undefined,
    { timeout },
  );
  if (result.isError) throw new Error("Settle Up rejected the tool call.");
  return result.structuredContent ?? result.content;
}
