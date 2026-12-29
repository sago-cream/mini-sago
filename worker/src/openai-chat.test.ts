import {
  discordContextFixtures,
  forwardedFilesFixture,
  contextFiles,
} from "../../contracts/test-fixtures/discord-context";
import { toChatbotMessage } from "../../src/chatbot/chatbot-context";
import { runCodexJob } from "./codex";
import {
  COMMUNITY_CHATBOT_PROFILE,
  type CodexJob,
} from "../../contracts/worker-contract";
import { expect, test } from "bun:test";
import OpenAI from "openai";
import { runOpenAIChat } from "./openai-chat";
import type { ChatbotMcpTraceCall } from "../../contracts/worker-contract";

async function emptyMcpResponse(request: Request) {
  if (request.method === "GET") return new Response(null, { status: 405 });
  if (request.method === "DELETE") return new Response(null, { status: 200 });
  const body = (await request.json()) as any;
  if (body.id === undefined) return new Response(null, { status: 202 });
  return Response.json({
    jsonrpc: "2.0",
    id: body.id,
    result:
      body.method === "initialize"
        ? {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "host", version: "1" },
          }
        : { tools: [] },
  });
}

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["reply"],
  properties: { reply: { type: "string" } },
};
const options = {
  apiKey: "test-key",
  ...COMMUNITY_CHATBOT_PROFILE,
  instructions: "Answer as MiniSago.",
  prompt: "Find the plan.",
  schema,
};
function streamResponse(output: unknown[], text?: string) {
  const response = {
    id: "resp-test",
    usage: {
      input_tokens: 42,
      input_tokens_details: {
        cached_tokens: 2,
        cache_write_tokens: 30,
        cache_write_tokens_details: { ttl_30m_tokens: 10, ttl_12h_tokens: 20 },
      },
    },
    object: "response",
    status: "completed",
    output,
  };
  const events: Record<string, unknown>[] = [
    {
      type: "response.created",
      response: { ...response, status: "in_progress", output: [] },
    },
  ];
  if (text)
    events.push(
      {
        type: "response.output_item.added",
        output_index: 0,
        item: {
          id: "msg-test",
          type: "message",
          role: "assistant",
          status: "in_progress",
          content: [],
        },
      },
      {
        type: "response.content_part.added",
        item_id: "msg-test",
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      },
      {
        type: "response.output_text.delta",
        item_id: "msg-test",
        output_index: 0,
        content_index: 0,
        delta: text,
      },
    );
  events.push({ type: "response.completed", response });
  return new Response(
    events
      .map(
        (event, index) =>
          `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: index })}\n\n`,
      )
      .join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}
const answer = (reply: string) => [
  {
    id: "msg-test",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: reply, annotations: [] }],
  },
];

test("uses API-key auth, stateless structured replies, and streamed text", async () => {
  const requests: any[] = [];
  const deltas: string[] = [];
  const tokens: number[] = [];
  const client = new OpenAI({
    apiKey: "test-key",
    fetch: async (_url, init) => {
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        "Bearer test-key",
      );
      requests.push(JSON.parse(String(init?.body)));
      return streamResponse(
        answer('{"reply":"我找到行程了"}'),
        '{"reply":"我找到行程了"}',
      );
    },
  });
  expect(
    await runOpenAIChat({
      ...options,
      client,
      webSearch: true,
      onInputTokens: (n) => tokens.push(n),
      onTextDelta: (delta) => deltas.push(delta),
    }),
  ).toBe('{"reply":"我找到行程了"}');
  expect(tokens).toEqual([42]);
  expect(deltas.join("")).toBe('{"reply":"我找到行程了"}');
  expect(requests[0]).toMatchObject({
    model: "gpt-6.3-astra",
    store: false,
    reasoning: { effort: "medium" },
    tools: [{ type: "web_search" }],
    text: { format: { type: "json_schema", strict: true, schema } },
  });
  expect(JSON.stringify(requests)).not.toContain("test-key");
});

test("shared Discord context reaches the actual worker model requests", async () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jivsAAAAASUVORK5CYII=",
    "base64",
  );
  const fileResponse = (image: boolean) =>
    new Response(image ? png : "document contents marker", {
      headers: { "Content-Type": image ? "image/png" : "text/plain" },
    });
  const host = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/media/"))
        return fileResponse(path.endsWith("forward-image"));
      return emptyMcpResponse(request);
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("https://cdn.discordapp.com/"))
        return Promise.resolve(fileResponse(url.endsWith(".png")));
      if (url.startsWith("https://api.nthusa.tw/"))
        return Promise.resolve(new Response("Unavailable", { status: 503 }));
      return originalFetch(input, init);
    },
    originalFetch,
  );
  try {
    for (const fixture of [
      ...discordContextFixtures,
      {
        name: "forwarded files",
        message: forwardedFilesFixture,
        markers: contextFiles.map((file) => file.filename),
      },
    ]) {
      const requestMessage = toChatbotMessage(fixture.message);
      const base = {
        id: "context-job",
        requesterUserId: "owner",
        channelId: "discord-thread",
        requestMessageId: requestMessage.id,
        request: fixture.message.content ?? "",
        requestMessage,
        messages: [],
      };
      const jobs: CodexJob[] = [
        {
          ...base,
          purpose: "answer",
          executionRoute: "chat",
          mcpAccessToken: "test-token",
        },
        { ...base, purpose: "execution_route", availableRepositories: [] },
        {
          ...base,
          purpose: "social_action",
          messages: [requestMessage],
          socialActionCandidateMessageIds: [requestMessage.id],
          availableTools: [],
        },
      ];
      for (const job of jobs) {
        let wire = "";
        const client = new OpenAI({
          apiKey: "test-key",
          fetch: async (_url, init) => {
            const body = JSON.parse(String(init?.body));
            wire = JSON.stringify(body.input);
            expect(body.tools).toContainEqual({ type: "web_search" });
            const reply =
              job.purpose === "answer"
                ? {
                    reply: "OK",
                    reaction: null,
                    referenceResolution: [],
                    artifacts: [],
                  }
                : job.purpose === "execution_route"
                  ? {
                      route: "chat",
                      repository: null,
                      threadTitle: null,
                      reason: "Test",
                    }
                  : { action: "ignore", messageId: null, emoji: null };
            return streamResponse(answer(JSON.stringify(reply)));
          },
        });
        await runCodexJob(job, {
          chatApiKey: "test-key",
          chatClient: client,
          chatbotAccess: {
            ownerUserId: "owner",
            guildIds: new Set(),
            channelIds: new Set(),
            roleIds: new Set(),
          },
          macFileRoots: [],
          mcpUrl: `http://localhost:${host.port}/mcp`,
          sandboxUrl: `http://localhost:${host.port}`,
        });
        for (const marker of fixture.markers) expect(wire).toContain(marker);
        if (
          fixture.name === "forwarded files" &&
          job.purpose !== "social_action"
        ) {
          expect(wire).toContain("input_image");
          expect(wire).toContain("document contents marker");
        } else if (fixture.name === "forwarded files") {
          expect(wire).toContain(
            "Attachment contents are not downloaded for ambient reactions",
          );
        }
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
    host.stop(true);
  }
});

test("runs only advertised MCP tools with request-bound context and preserves reasoning", async () => {
  const requests: any[] = [];
  const traces: ChatbotMcpTraceCall[] = [];
  const usage: import("../../contracts/worker-contract").ApiUsage[] = [];
  const client = new OpenAI({
    apiKey: "test-key",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      if (requests.length === 1)
        return streamResponse([
          {
            id: "reasoning-test",
            type: "reasoning",
            summary: [],
            encrypted_content: "encrypted-test",
          },
          {
            type: "function_call",
            name: "minisago__lookup",
            call_id: "call-test",
            arguments: '{"query":"plan"}',
          },
        ]);
      expect(body.instructions).toContain("Respect the host-bound requester.");
      expect(body.input).toContainEqual({
        type: "function_call_output",
        call_id: "call-test",
        output: [
          {
            type: "input_text",
            text: '{"query":"plan","requester":"member-1"}',
          },
        ],
      });
      expect(
        body.input.some(
          (item: any) => item.encrypted_content === "encrypted-test",
        ),
      ).toBe(true);
      return streamResponse(answer('{"reply":"Found"}'));
    },
  });
  expect(
    await runOpenAIChat({
      ...options,
      client,
      servers: [
        {
          name: "minisago",
          command: process.execPath,
          args: [`${import.meta.dir}/test-fixtures/chat-mcp.ts`],
          env: { PATH: process.env.PATH!, TEST_REQUESTER: "member-1" },
        },
      ],
      onUsage: (e) => usage.push(e),
      onMcpToolCall: (call) => traces.push(call),
    }),
  ).toBe('{"reply":"Found"}');
  expect(usage[0]).toMatchObject({ cached: 2, write30m: 10, write12h: 20 });
  expect(usage.map((e) => [e.service, e.tool, e.input])).toEqual([
    ["responses", undefined, 42],
    ["tool", "lookup", undefined],
    ["responses", "lookup", 42],
  ]);
  expect(traces).toEqual([
    { name: "lookup", arguments: { query: "plan" }, status: "complete" },
  ]);
  expect(requests).toHaveLength(2);
});

test("rejects unadvertised tools and exhausted API credit without a Codex fallback", async () => {
  const client = new OpenAI({
    apiKey: "test-key",
    fetch: async () =>
      streamResponse([
        {
          type: "function_call",
          name: "run_shell",
          call_id: "call-test",
          arguments: "{}",
        },
      ]),
  });
  await expect(runOpenAIChat({ ...options, client })).rejects.toThrow(
    "unadvertised tool",
  );
  const exhausted = new OpenAI({
    apiKey: "test-key",
    maxRetries: 0,
    fetch: async () =>
      Response.json(
        {
          error: {
            message: "No API credits remain",
            type: "insufficient_quota",
            code: "credit_balance_exhausted",
          },
        },
        { status: 429 },
      ),
  });
  await expect(
    runOpenAIChat({ ...options, client: exhausted }),
  ).rejects.toThrow("No API credits remain");
});

test("cancels before connecting tools or sending an API request", async () => {
  let calls = 0;
  const client = new OpenAI({
    apiKey: "test-key",
    fetch: async () => {
      calls++;
      return streamResponse(answer("{}"));
    },
  });
  const controller = new AbortController();
  controller.abort();
  await expect(
    runOpenAIChat({ ...options, client, signal: controller.signal }),
  ).rejects.toThrow();
  expect(calls).toBe(0);
});

test("worker-local tools participate in the API tool loop without a subprocess", async () => {
  let requests = 0;
  const traces: ChatbotMcpTraceCall[] = [];
  const client = new OpenAI({
    apiKey: "test-key",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      requests++;
      if (requests === 1) {
        expect(body.tools).toContainEqual({
          type: "function",
          name: "minisago_media__generate_image",
          description: "Generate",
          parameters: { type: "object" },
          strict: false,
        });
        return streamResponse([
          {
            type: "function_call",
            name: "minisago_media__generate_image",
            call_id: "image-call",
            arguments: '{"prompt":"Draw"}',
          },
        ]);
      }
      expect(body.input).toContainEqual({
        type: "function_call_output",
        call_id: "image-call",
        output: [
          {
            type: "input_text",
            text: '{"status":"complete","mediaId":"image-result"}',
          },
        ],
      });
      return streamResponse(answer('{"reply":"Done"}'));
    },
  });
  expect(
    await runOpenAIChat({
      ...options,
      client,
      onMcpToolCall: (call) => traces.push(call),
      localTools: [
        {
          name: "minisago_media__generate_image",
          traceName: "generate_image",
          description: "Generate",
          parameters: { type: "object" },
          async call(args, signal) {
            expect(args).toEqual({ prompt: "Draw" });
            expect(signal?.aborted).not.toBe(true);
            const result = { status: "complete", mediaId: "image-result" };
            return {
              content: [{ type: "text", text: JSON.stringify(result) }],
              structuredContent: result,
            };
          },
        },
      ],
    }),
  ).toBe('{"reply":"Done"}');
  expect(traces).toEqual([
    {
      name: "generate_image",
      arguments: { prompt: "Draw" },
      status: "complete",
    },
  ]);
});

test("all hosted job kinds require an API key before workspace or runtime setup", async () => {
  const { runCodexJob } = await import("./codex");
  const base = {
    id: "test",
    requesterUserId: "owner",
    channelId: "channel",
    requestMessageId: "message",
    request: "Hello",
    messages: [],
  };
  const runOptions = {
    chatbotAccess: {
      ownerUserId: "owner",
      guildIds: new Set<string>(),
      channelIds: new Set<string>(),
      roleIds: new Set<string>(),
    },
    macFileRoots: [],
    mcpUrl: "http://unavailable",
    sandboxUrl: "http://unavailable",
  };
  for (const job of [
    {
      ...base,
      purpose: "answer",
      executionRoute: "chat",
      mcpAccessToken: "token",
    },
    {
      ...base,
      purpose: "answer",
      executionRoute: "chat",
      mcpAccessToken: "token",
      streamReply: true,
    },
    {
      ...base,
      purpose: "answer",
      executionRoute: "mac",
      mcpAccessToken: "token",
    },
    { ...base, purpose: "execution_route" },
    {
      ...base,
      purpose: "social_action",
      availableTools: [],
      socialActionCandidateMessageIds: [],
    },
    { ...base, purpose: "x_post_digest" },
  ] as import("../../contracts/worker-contract").CodexJob[]) {
    await expect(runCodexJob(job, runOptions)).rejects.toThrow(
      "OPENAI_API_KEY is required",
    );
  }
});

test("Mac file requests use the API and bounded filename tool, including final file delivery", async () => {
  const { runCodexJob } = await import("./codex");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(join(tmpdir(), "minisago-api-mac-"));
  const path = join(root, "report.txt");
  await writeFile(path, "Requested file contents");
  const host = Bun.serve({
    port: 0,
    fetch: emptyMcpResponse,
  });
  const originalFetch = globalThis.fetch;
  const mockFetch = Object.assign(
    (input: any, init?: RequestInit) =>
      (input instanceof Request ? input.url : String(input)).startsWith(
        "https://api.nthusa.tw/",
      )
        ? Promise.resolve(new Response("Unavailable", { status: 503 }))
        : originalFetch(input, init),
    originalFetch,
  );
  globalThis.fetch = mockFetch;
  const traces: ChatbotMcpTraceCall[] = [];
  let calls = 0;
  const client = new OpenAI({
    apiKey: "test-key",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      calls++;
      if (calls === 1) {
        expect(
          body.tools.some(
            (tool: any) => tool.name === "mac_files__search_files",
          ),
        ).toBe(true);
        return streamResponse([
          {
            type: "function_call",
            name: "mac_files__search_files",
            call_id: "files-call",
            arguments: '{"query":"report"}',
          },
        ]);
      }
      expect(JSON.stringify(body.input)).toContain(path);
      return streamResponse(
        answer(
          JSON.stringify({
            reply: "I found your report.",
            reaction: null,
            referenceResolution: [],
            files: [path],
          }),
        ),
      );
    },
  });
  try {
    const result = await runCodexJob(
      {
        id: "mac-file",
        purpose: "answer",
        requesterUserId: "owner",
        executionRoute: "mac",
        mcpAccessToken: "host-token",
        channelId: "channel",
        requestMessageId: "message",
        request: "Find report.txt on my Mac",
        messages: [],
      },
      {
        chatApiKey: "test-key",
        chatClient: client,
        chatbotAccess: {
          ownerUserId: "owner",
          guildIds: new Set(),
          channelIds: new Set(),
          roleIds: new Set(),
        },
        macFileRoots: [root],
        mcpUrl: String(host.url),
        sandboxUrl: "http://unused",
        onMcpToolCall: (call) => traces.push(call),
      },
    );
    expect(result.files).toHaveLength(1);
    expect(result.files[0]?.filename).toBe("report.txt");
    expect(Buffer.from(result.files[0]!.data, "base64").toString()).toBe(
      "Requested file contents",
    );
    expect(traces[0]?.name).toBe("search_files");
    expect(calls).toBe(2);
  } finally {
    globalThis.fetch = originalFetch;
    host.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("FX research uses one bounded tool-free API call and is owner-only", async () => {
  const job = {
    id: "fx",
    purpose: "fx_lab_research" as const,
    requesterUserId: "owner",
    channelId: "lab",
    requestMessageId: "fx",
    request: '{"fixing":"2026-06-25","fiveChangePct":{"EUR":0.5}}',
    messages: [],
  };
  let calls = 0;
  const decision = {
    action: "hold",
    currency: null,
    notionalUsd: 0,
    rationale: "The observed EUR change is not enough evidence.",
    nextReview: { minutes: 90, watches: [], note: "" },
    shareHold: false,
  };
  const client = new OpenAI({
    apiKey: "test-key",
    fetch: async (_url, init) => {
      calls++;
      const body = JSON.parse(String(init?.body));
      expect(body.tools).toEqual([]);
      expect(body.max_output_tokens).toBe(1500);
      expect(body.model).toBe("gpt-6.3-astra");
      expect(body.reasoning.effort).toBe("medium");
      expect(body.instructions).toContain("broker practice FX account");
      expect(body.instructions).toContain("You are MiniSago (迷你西米露)");
      expect(body.instructions).toContain("Casual: no commas or periods");
      expect(body.instructions).not.toContain("include a personal reflection");
      expect(body.instructions).toContain("Traditional Chinese");
      expect(body.instructions).toContain("in the first person");
      expect(body.instructions).toContain(
        "Never claim an order was sent or filled",
      );
      expect(body.instructions).not.toContain("Prefer holding");
      expect(
        body.text.format.schema.properties.nextReview.properties.minutes.type,
      ).toBe("integer");
      expect(body.text.format.schema.required).toContain("shareHold");
      expect(body.text.format.schema.properties.notionalUsd.maximum).toBe(
        Number.MAX_SAFE_INTEGER,
      );
      expect(JSON.stringify(body.input)).toContain("2026-06-25");
      return streamResponse(answer(JSON.stringify(decision)));
    },
  });
  const options = {
    chatApiKey: "test-key",
    chatClient: client,
    chatbotAccess: {
      ownerUserId: "owner",
      guildIds: new Set<string>(),
      channelIds: new Set<string>(),
      roleIds: new Set<string>(),
    },
    macFileRoots: [],
    mcpUrl: "http://unused",
    sandboxUrl: "http://unused",
  };
  const result = await runCodexJob(job, options);
  expect(JSON.parse(result.content)).toEqual(decision);
  expect(result.files).toEqual([]);
  await expect(
    runCodexJob({ ...job, requesterUserId: "community-user" }, options),
  ).rejects.toThrow("background");
  expect(calls).toBe(1);
  let failed = 0;
  const unavailable = new OpenAI({
    apiKey: "test-key",
    fetch: async () => {
      failed++;
      return new Response("unavailable", { status: 503 });
    },
  });
  await expect(
    runCodexJob(job, { ...options, chatClient: unavailable }),
  ).rejects.toThrow();
  expect(failed).toBe(1);
});

test("discovers servers concurrently and publishes complete tool sets in configured order", async () => {
  const secondListed = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<void>();
  const order: string[] = [];
  const host = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = await request.json();
      if (id == null) return new Response(null, { status: 202 });
      const name = new URL(request.url).pathname.slice(1);
      const reply = (result: unknown) =>
        Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize")
        return reply({
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name, version: "1" },
          instructions: name,
        });
      if (name === "stalled") await stalled.promise;
      if (name === "first") await secondListed.promise;
      if (name === "second") secondListed.resolve();
      if (name === "broken" && params?.cursor)
        return Response.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: "page failure" },
        });
      if (name === "first" || name === "second") order.push(name);
      return reply({
        tools: [{ name: "lookup", inputSchema: { type: "object" } }],
        ...(name === "broken" ? { nextCursor: "more" } : {}),
      });
    },
  });
  const server = (name: string, path = name) => ({
    name,
    url: new URL(path, host.url).href,
  });
  const requests: any[] = [];
  const client = new OpenAI({
    apiKey: "test-key",
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return streamResponse(answer("{}"));
    },
  });
  try {
    await runOpenAIChat({
      ...options,
      client,
      servers: [
        server("first"),
        { ...server("broken"), optional: true },
        server("second"),
      ],
    });
    expect(order).toEqual(["second", "first"]);
    expect(requests[0].instructions).toBe(
      options.instructions + "\n\nfirst\n\nsecond",
    );
    expect(requests[0].tools.map((t: { name: string }) => t.name)).toEqual([
      "first__lookup",
      "second__lookup",
    ]);
    await expect(
      runOpenAIChat({
        ...options,
        client,
        servers: [server("first"), server("first", "second")],
      }),
    ).rejects.toThrow("Duplicate MCP tool name");
    await expect(
      runOpenAIChat({
        ...options,
        client,
        servers: [
          server("second"),
          server("broken"),
          { ...server("stalled"), optional: true },
        ],
      }),
    ).rejects.toThrow("page failure");
    expect(requests).toHaveLength(1);
  } finally {
    stalled.resolve();
    secondListed.resolve();
    host.stop(true);
  }
});

test("FX reviews can query only the isolated research desk and finish after four lookups", async () => {
  const { openFxResearch } = await import("../../src/discord/fx-lab/research");
  const { FxLabStore } = await import("../../src/discord/fx-lab/store");
  const { handleChatbotMcpRequest } = await import("../../src/chatbot/mcp");
  const store = new FxLabStore(":memory:");
  const at = Date.parse("2026-06-25T12:00:00Z");
  const prices = { EUR: 1.1, JPY: 0.007, CHF: 1.2, GBP: 1.3 };
  const units = { EUR: 1000, JPY: 0, CHF: 0, GBP: 0 };
  const account = {
    units,
    observedAt: new Date(at).toISOString(),
    balance: 10000,
    nav: 10000,
    peakNav: 10000,
    unrealizedPl: 0,
    netBalanceChange: 0,
    openSwap: 0,
    openCommission: 0,
    grossUsd: 1100,
    minNotionalUsd: prices,
    positions: [
      {
        currency: "EUR" as const,
        instrument: "EURUSD",
        baseUnits: 1000,
        entryPrice: 1.08,
        bid: 1.09,
        ask: 1.11,
      },
    ],
  };
  for (const [i, EUR] of [1.08, 1.12, 1.1].entries())
    store.mark({
      at: at - (2 - i) * 60000,
      prices: { ...prices, EUR },
      nav: 10000,
      peak: 10000,
      gross: 1100,
    });
  const history = Array.from({ length: 25 }, (_, i) => ({
    date: new Date(at - i * 86400000).toISOString().slice(0, 10),
    prices,
  }));
  const prior = new Date(at - 3600000);
  store.begin(history, prior, account, {
    trigger: "hourly",
    events: [],
    key: "2026-06-25T11:00",
  });
  store.finish(
    "2026-06-25T11:00",
    {
      action: "buy",
      currency: "EUR",
      notionalUsd: 1100,
      rationale: "entry thesis",
    },
    prior,
  );
  store.claimBroker({
    date: "2026-06-25T11:00",
    status: "filled",
    transactionId: "secret-order",
    reason: "filled",
    observedAt: prior.toISOString(),
  });
  const record = store.begin(history, new Date(at), account, {
    trigger: "hourly",
    events: [],
    key: "2026-06-25T12:00",
  })!;
  const session = openFxResearch(store, record, async () => [
    {
      source: "ECB",
      event: "policy statement",
      date: "2026-06-24",
      excerpt: "sample inflation news",
      url: "https://hidden.invalid",
    },
  ]);
  const host = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: handleChatbotMcpRequest,
  });
  const requests = [
    [
      "price_history",
      { currency: "EUR", minutesPerBar: 5, bars: 2 },
      '"high":1.12',
    ],
    ["market_news", { keyword: "inflation" }, "sample inflation news"],
    ["positions", { currency: "EUR" }, '"entryPrice":1.08'],
    ["trade_history", { fillsOnly: true }, "entry thesis"],
  ] as const;
  let round = 0;
  const decision = {
    action: "hold",
    currency: null,
    notionalUsd: 0,
    rationale: "先看看",
    nextReview: { minutes: 30, note: "", watches: [] },
    shareHold: false,
  };
  const client = new OpenAI({
    apiKey: "test-key",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.prompt_cache_options).toEqual({
        mode: "explicit",
        ttl: "12h",
      });
      expect(body.input[0].role).toBe("developer");
      expect(body.input[0].content[0].prompt_cache_breakpoint).toEqual({
        mode: "explicit",
      });
      expect(body.input[2].role).toBe("assistant");
      expect(body.input[2].content).toContain("entry thesis");
      expect(body.input[3].content).toContain("filled");
      expect(JSON.stringify(body)).not.toContain(session.token);
      expect(JSON.stringify(body)).not.toContain("secret-order");
      expect(JSON.stringify(body)).not.toContain("hidden.invalid");
      if (round > 0)
        expect(body.input.at(-1).output[0].text).toContain(
          requests[round - 1]![2],
        );
      if (round === 4) {
        expect(body.tool_choice).toBe("none");
        return streamResponse(answer(JSON.stringify(decision)));
      }
      expect(body.tools.map((t: { name: string }) => t.name).sort()).toEqual(
        [
          ...requests.map(([name]) => "fx__" + name),
          "fx__announce",
          "fx__announcement_history",
          "fx__strategy",
          "fx__performance",
          "fx__remember",
          "fx__recall",
        ].sort(),
      );
      const [name, args] = requests[round++]!;
      return streamResponse([
        {
          type: "function_call",
          name: "fx__" + name,
          call_id: "test-" + round,
          arguments: JSON.stringify(args),
        },
      ]);
    },
  });
  try {
    const result = await runCodexJob(
      {
        id: "desk",
        purpose: "fx_lab_research",
        requesterUserId: "owner",
        channelId: "lab",
        requestMessageId: "desk",
        messages: [],
        request: "{}",
        fxResearchToken: session.token,
        fxTurns: store.conversation(),
      },
      {
        chatApiKey: "test-key",
        chatClient: client,
        chatbotAccess: {
          ownerUserId: "owner",
          guildIds: new Set(),
          channelIds: new Set(),
          roleIds: new Set(),
        },
        macFileRoots: [],
        mcpUrl: host.url.href,
        sandboxUrl: "http://unused",
      },
    );
    expect(JSON.parse(result.content)).toEqual(decision);
    expect(round).toBe(4);
    session.revoke();
    expect(
      (
        await fetch(host.url, {
          headers: { Authorization: "Bearer " + session.token },
        })
      ).status,
    ).toBe(401);
  } finally {
    session.revoke();
    host.stop(true);
    store.close();
  }
});

test.each([2, 1.5])(
  "the final chat round cannot execute an unacknowledged tool call",
  async (maxRounds) => {
    const choices: unknown[] = [];
    let writes = 0;
    const client = new OpenAI({
      apiKey: "fixture",
      fetch: async (_url, init) => {
        choices.push(JSON.parse(String(init?.body)).tool_choice);
        return streamResponse([
          {
            type: "function_call",
            name: "write",
            call_id: "call-" + choices.length,
            arguments: "{}",
          },
        ]);
      },
    });
    await expect(
      runOpenAIChat({
        ...options,
        client,
        maxRounds,
        localTools: [
          {
            name: "write",
            traceName: "write",
            description: "fixture",
            parameters: { type: "object" },
            async call() {
              writes++;
              return { content: [{ type: "text", text: "ok" }] };
            },
          },
        ],
      }),
    ).rejects.toThrow("tool-call limit");
    expect(writes).toBe(1);
    expect(choices).toEqual([undefined, "none"]);
  },
);
