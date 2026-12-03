import { describe, expect, test } from "bun:test";

import type { ChatbotJob } from "../../contracts/worker-contract";
import { failureKindForCause, formatJobFailure } from "./client";

const job: ChatbotJob = {
  id: "job-123",
  requesterUserId: "owner",
  purpose: "answer",
  executionRoute: "oracle",
  repository: "sago-cream/mini-sago",
  mcpAccessToken: "test-token",
  channelId: "thread-1",
  requestMessageId: "message-1",
  request: "fix it",
  messages: [],
  developerTask: { id: "task-456" },
};

describe("worker failure reporting", () => {
  test("reports enough context to diagnose and retry a coding failure", () => {
    expect(formatJobFailure(job, "testing", "Network timeout")).toBe(
      "Phase: testing\nCause: Network timeout\nRepository: sago-cream/mini-sago\nRetry: safe\nLogs: worker job job-123",
    );
  });

  test("classifies failures without exposing their details to Discord", () => {
    expect(failureKindForCause("API worker is busy.")).toBe("unavailable");
    expect(failureKindForCause("Codex request timed out.")).toBe("timeout");
    expect(failureKindForCause("Malformed output")).toBe("internal");
    expect(failureKindForCause("Network timeout", true)).toBe("internal");
  });
});

test.each([false, true])(
  "serves trace and task recovery reads even when all generation slots are occupied (recovery %s)",
  async (recover) => {
    const { MacAgentClient } = await import("./client");
    const replies: unknown[] = [];
    const currentJobs = new Map([["active-answer", new AbortController()]]);
    const developerTask = recover
      ? {
          id: "preserved-task",
          requesterUserId: "owner",
          repository: "sago-cream/mini-sago",
          request: "fix it",
          resumeSessionId: "codex-session",
        }
      : undefined;
    const receiver = {
      config: { maxConcurrentJobs: 1 },
      currentJobs,
      traceStore: {
        previousTrace: () => undefined,
        preservedDeveloperTask: () => developerTask,
      },
      send: (message: unknown) => replies.push(message),
    };
    const handle = (
      MacAgentClient.prototype as unknown as {
        handleJob: (this: typeof receiver, job: ChatbotJob) => Promise<void>;
      }
    ).handleJob;
    await handle.call(receiver, {
      id: "lazy-read",
      purpose: "trace_lookup",
      requesterUserId: "owner",
      channelId: "channel",
      requestMessageId: "message",
      request: "why?",
      messages: [],
    });
    expect(replies).toEqual([
      {
        type: "result",
        jobId: "lazy-read",
        ok: true,
        content: JSON.stringify({
          status: "not_found",
          ...(developerTask ? { developerTask } : {}),
        }),
      },
    ]);
    expect(currentJobs.size).toBe(1);
    expect(currentJobs.has("active-answer")).toBe(true);
  },
);

test("worker session monitoring starts while the initial Skillbook sync is pending", async () => {
  const { MacAgentClient } = await import("./client");
  const events: string[] = [];
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const client = Object.assign(Object.create(MacAgentClient.prototype), {
    config: { headless: false },
    stopped: false,
    skillbook: {
      start() {
        events.push("sync");
        return pending;
      },
    },
    sessionMonitor: {
      start() {
        events.push("session");
      },
    },
  }) as InstanceType<typeof MacAgentClient>;
  try {
    client.start();
    expect(events).toEqual(["sync", "session"]);
  } finally {
    finish();
    await pending;
  }
});

test.each([undefined, "test-key"])(
  "worker health requires API configuration (%s)",
  async (chatApiKey) => {
    const { MacAgentClient } = await import("./client");
    const client = Object.assign(Object.create(MacAgentClient.prototype), {
      config: { chatApiKey },
      unlocked: true,
      authenticated: true,
      socket: { readyState: WebSocket.OPEN },
      currentJobs: new Map(),
    }) as InstanceType<typeof MacAgentClient>;
    expect(client.health()).toMatchObject({
      ok: Boolean(chatApiKey),
      bridge: true,
      chatBackend: "openai-api",
      apiConfigured: Boolean(chatApiKey),
    });
  },
);
