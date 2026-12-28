import OpenAI from "openai";
import { toResponseInputItems } from "openai/lib/responses/ResponseInputItems";
import type {
  ResponseInput,
  ResponseInputContent,
  Tool,
} from "openai/resources/responses/responses";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  type CallToolResult,
  CallToolResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type {
  ApiUsage,
  ChatbotMcpTraceCall,
} from "../../contracts/worker-contract";

export type ChatToolServer = {
  name: string;
  url?: string;
  token?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  optional?: boolean;
};

export type ChatLocalTool = {
  name: string;
  traceName: string;
  description: string;
  parameters: Record<string, unknown>;
  call(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<CallToolResult>;
};

type ChatOptions = {
  apiKey: string;
  model: string;
  reasoningEffort: "low" | "medium" | "high";
  instructions: string;
  prompt: string;
  schema: Record<string, unknown>;
  imagePaths?: string[];
  servers?: ChatToolServer[];
  localTools?: ChatLocalTool[];
  webSearch?: boolean;
  maxOutputTokens?: number;
  singleAttempt?: boolean;
  maxRounds?: number;
  fxTurns?: import("../../contracts/worker-contract").FxLabResearchJob["fxTurns"];

  onUsage?: (usage: ApiUsage) => void;
  onInputTokens?: (tokens: number) => void;
  onTextDelta?: (delta: string) => void;
  onMcpToolCall?: (call: ChatbotMcpTraceCall) => void;
  signal?: AbortSignal;
  client?: OpenAI;
};

type BoundTool = {
  name: string;
  call(args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
};
const MAX_TOOL_ROUNDS = 24;

/** The model only sees advertised tools; request-bound MCP hosts authorize every call. */
export async function runOpenAIChat(options: ChatOptions): Promise<string> {
  const openai = options.client ?? new OpenAI({ apiKey: options.apiKey });
  const clients: Client[] = [];
  const tools: Tool[] = options.webSearch ? [{ type: "web_search" }] : [];
  const boundTools = new Map<string, BoundTool>();
  const serverInstructions: string[] = [];
  try {
    for (const tool of options.localTools ?? []) {
      if (boundTools.has(tool.name)) throw new Error("Duplicate tool name.");
      tools.push({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        strict: false,
      });
      boundTools.set(tool.name, { name: tool.traceName, call: tool.call });
    }
    // Discover independently, then publish complete servers in configuration
    // order so response timing cannot affect the prompt or duplicate handling.
    const servers = options.servers ?? [];
    const discoveries = servers.map((server) => {
      options.signal?.throwIfAborted();
      const client = new Client({ name: "minisago-chat", version: "1.0.0" });
      clients.push(client);
      // Observe every failure immediately, even when an earlier required
      // server fails first and the finally block closes pending transports.
      return discoverTools(server, client, options.signal).catch(
        (error: unknown) => ({ error }),
      );
    });
    for (const [index, discovery] of discoveries.entries()) {
      const server = servers[index]!;
      try {
        const result = await discovery;
        if ("error" in result) throw result.error;
        const { serverTools, bindings, instructions } = result;
        for (const name of bindings.keys()) {
          if (boundTools.has(name)) throw new Error("Duplicate MCP tool name.");
        }
        tools.push(...serverTools);
        for (const [name, tool] of bindings) boundTools.set(name, tool);
        if (instructions) serverInstructions.push(instructions);
      } catch (error) {
        await clients[index]!.close().catch(() => undefined);
        if (!server.optional || options.signal?.aborted) throw error;
        console.warn(`Optional chat tool server ${server.name} unavailable.`);
      }
    }

    const content: ResponseInputContent[] = [
      { type: "input_text", text: options.prompt },
    ];
    for (const path of options.imagePaths ?? []) {
      const file = Bun.file(path);
      content.push({
        type: "input_image",
        image_url: `data:${file.type};base64,${Buffer.from(await file.arrayBuffer()).toString("base64")}`,
        detail: "auto",
      });
    }
    let previousTool: string | undefined;
    const instructions = [options.instructions, ...serverInstructions].join(
      "\n\n",
    );
    const input: ResponseInput = [];
    if (options.fxTurns) {
      // Only stable policy and tool definitions get the extended write rate.
      input.push({
        role: "developer",
        content: [
          {
            type: "input_text",
            text: instructions,
            prompt_cache_breakpoint: { mode: "explicit" },
          },
        ],
      });
      for (const turn of options.fxTurns) {
        input.push(
          { role: "user", content: turn.observation },
          { role: "assistant", content: turn.reply },
          {
            role: "user",
            content: JSON.stringify({ brokerOutcome: turn.outcome }),
          },
        );
      }
    }
    input.push({ role: "user", content });
    const rounds =
      options.maxRounds ?? (options.singleAttempt ? 1 : MAX_TOOL_ROUNDS);
    for (let round = 0; round < rounds; round++) {
      options.signal?.throwIfAborted();
      const start = Date.now();
      const response = await (async () => {
        const stream = openai.responses.stream(
          {
            model: options.model,
            ...(options.maxOutputTokens
              ? { max_output_tokens: options.maxOutputTokens }
              : {}),
            ...(options.fxTurns
              ? {
                  prompt_cache_options: {
                    mode: "explicit" as const,
                    ttl: "12h" as const,
                  },
                }
              : { instructions }),
            input,
            // Reserve the final round for an answer that can acknowledge earlier actions.
            tools,
            ...((options.fxTurns || boundTools.size) && round + 1 >= rounds
              ? { tool_choice: "none" as const }
              : {}),
            // Retain encrypted reasoning locally for stateless tool continuations.
            store: false,
            include: ["reasoning.encrypted_content"],
            reasoning: { effort: options.reasoningEffort },
            parallel_tool_calls: false,
            text: {
              verbosity: "medium",
              format: {
                type: "json_schema",
                name: "minisago_reply",
                schema: options.schema,
                strict: true,
              },
            },
          },
          {
            signal: options.signal,
            ...(options.singleAttempt ? { maxRetries: 0 } : {}),
          },
        );
        stream.on("response.output_text.delta", (event) =>
          options.onTextDelta?.(event.delta),
        );
        return stream.finalResponse();
      })().catch((error) => {
        options.onUsage?.({
          service: "responses",
          model: options.model,
          tool: previousTool,
          failed: true,
          ms: Date.now() - start,
        });
        throw error;
      });
      const details = response.usage?.input_tokens_details;
      const writes = details?.cache_write_tokens_details;
      options.onUsage?.({
        service: "responses",
        model: options.model,
        tool: previousTool,
        failed: response.status !== "completed",
        ms: Date.now() - start,
        input: response.usage?.input_tokens,
        cached: details?.cached_tokens,
        write30m:
          writes?.ttl_30m_tokens ??
          (options.fxTurns ? undefined : details?.cache_write_tokens),
        write12h:
          writes?.ttl_12h_tokens ??
          (options.fxTurns ? details?.cache_write_tokens : undefined),
        output: response.usage?.output_tokens,
      });
      for (const item of response.output)
        if (item.type === "web_search_call")
          options.onUsage?.({
            service: "web_search",
            model: options.model,
            tool: "web_search",
            failed: item.status !== "completed",
            ms: 0,
          });
      if (response.usage) options.onInputTokens?.(response.usage.input_tokens);
      if (response.status !== "completed")
        throw new Error(`OpenAI chat response ${response.status}.`);
      const calls = response.output.filter(
        (item) => item.type === "function_call",
      );
      if (!calls.length) {
        if (!response.output_text)
          throw new Error("OpenAI chat returned no answer.");
        return response.output_text;
      }
      if (round + 1 >= rounds) break;
      input.push(...toResponseInputItems(response.output));
      for (const call of calls) {
        options.signal?.throwIfAborted();
        const tool = boundTools.get(call.name);
        if (!tool) throw new Error("OpenAI requested an unadvertised tool.");
        const args: unknown = JSON.parse(call.arguments);
        if (!args || typeof args !== "object" || Array.isArray(args))
          throw new Error("OpenAI returned invalid tool arguments.");
        const arguments_ = args as Record<string, unknown>;
        const toolStart = Date.now();
        const result = await (async () =>
          CallToolResultSchema.parse(
            await tool.call(arguments_, options.signal),
          ))().catch((error) => {
          options.onUsage?.({
            service: "tool",
            tool: tool.name,
            model: options.model,
            failed: true,
            ms: Date.now() - toolStart,
          });
          throw error;
        });
        previousTool = calls.length === 1 ? tool.name : "multiple_tools";
        options.onUsage?.({
          service: "tool",
          tool: tool.name,
          model: options.model,
          failed:
            !!result.isError ||
            [
              "error",
              "failed",
              "unavailable",
              "forbidden",
              "cancelled",
            ].includes(String(result.structuredContent?.status)),
          ms: Date.now() - toolStart,
        });
        const structured = result.structuredContent as
          | Record<string, unknown>
          | undefined;
        options.onMcpToolCall?.({
          name: tool.name,
          arguments: arguments_,
          ...(typeof structured?.status === "string"
            ? { status: structured.status }
            : {}),
        });
        const output: ResponseInputContent[] = [];
        for (const block of result.content) {
          if (block.type === "text")
            output.push({ type: "input_text", text: block.text });
          else if (block.type === "image")
            output.push({
              type: "input_image",
              image_url: `data:${block.mimeType};base64,${block.data}`,
              detail: "auto",
            });
        }
        if (!output.length)
          output.push({ type: "input_text", text: JSON.stringify(result) });
        if (result.isError)
          output.unshift({
            type: "input_text",
            text: "Tool execution failed.",
          });
        input.push({
          type: "function_call_output",
          call_id: call.call_id,
          output,
        });
      }
    }
    throw new Error("OpenAI chat exceeded its tool-call limit.");
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
  }
}

async function discoverTools(
  server: ChatToolServer,
  client: Client,
  signal?: AbortSignal,
) {
  const serverTools: Tool[] = [];
  const bindings = new Map<string, BoundTool>();
  const transport = server.url
    ? new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: {
          ...(server.token
            ? { headers: { Authorization: `Bearer ${server.token}` } }
            : {}),
        },
      })
    : new StdioClientTransport({
        command: server.command!,
        args: server.args,
        env: server.env,
        stderr: "ignore",
      });
  await client.connect(transport, {
    signal,
    timeout: 10_000,
  });
  const instructions = client.getInstructions();
  let cursor: string | undefined;
  do {
    const listing = await client.listTools(cursor ? { cursor } : {}, {
      signal,
      timeout: 10_000,
    });
    for (const tool of listing.tools) {
      const name = `${server.name}__${tool.name}`;
      if (name.length > 64 || !/^[a-zA-Z0-9_-]+$/u.test(name))
        throw new Error("MCP tool name is not supported by the API.");
      if (bindings.has(name)) throw new Error("Duplicate MCP tool name.");
      serverTools.push({
        type: "function",
        name,
        description: tool.description ?? tool.name,
        parameters: tool.inputSchema,
        // MCP schemas retain optional fields and are validated by the host.
        strict: false,
      });
      bindings.set(name, {
        name: tool.name,
        call: (args, signal) =>
          client.callTool(
            { name: tool.name, arguments: args },
            CallToolResultSchema,
            { signal, timeout: 270_000 },
          ),
      });
    }
    cursor = listing.nextCursor;
  } while (cursor);
  return { serverTools, bindings, instructions };
}
