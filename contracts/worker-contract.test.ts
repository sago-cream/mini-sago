import { describe, expect, test } from "bun:test";

import { parseChatbotJob } from "./worker-contract";

const common = {
  id: "job-1",
  requesterUserId: "user-1",
  channelId: "channel-1",
  requestMessageId: "message-1",
  request: "hello",
  messages: [],
};

describe("chatbot job protocol", () => {
  test("accepts each valid job shape", () => {
    expect(
      parseChatbotJob({
        ...common,
        purpose: "execution_route",
        availableRepositories: ["sago-cream/mini-sago"],
        capabilities: [
          {
            id: "feature_availability",
            category: "system",
            availability: "available",
            description: "Change feature coverage with a host-bound tool.",
            tools: ["configure_feature_availability"],
          },
        ],
      })?.purpose,
    ).toBe("execution_route");
    expect(
      parseChatbotJob({ ...common, purpose: "trace_lookup" })?.purpose,
    ).toBe("trace_lookup");
    expect(
      parseChatbotJob({ ...common, purpose: "x_post_digest" })?.purpose,
    ).toBe("x_post_digest");
    expect(
      parseChatbotJob({
        ...common,
        purpose: "social_action",
        availableTools: [],
        socialActionCandidateMessageIds: ["message-2"],
      })?.purpose,
    ).toBe("social_action");
    expect(
      parseChatbotJob({
        ...common,
        purpose: "answer",
        executionRoute: "chat",
        mcpAccessToken: "token",
        capabilities: [
          {
            id: "conversation",
            category: "conversation",
            availability: "available",
            description: "Answer from supplied context.",
          },
        ],
      })?.purpose,
    ).toBe("answer");
    expect(
      parseChatbotJob({
        ...common,
        purpose: "answer",
        executionRoute: "oracle",
        repository: "sago-cream/mini-sago",
        mcpAccessToken: "token",
        developerTask: {
          id: "task-1",
          currentRequesterUserId: "participant-1",
        },
      })?.purpose,
    ).toBe("answer");
  });

  test("routing accepts only an advertised current project", () => {
    const route = {
      ...common,
      purpose: "execution_route" as const,
      availableRepositories: ["owner/repo"],
      currentRepository: "owner/repo",
    };
    expect(parseChatbotJob(route)).toEqual(route);
    expect(
      parseChatbotJob({ ...route, currentRepository: "owner/unknown" }),
    ).toBeNull();
    expect(parseChatbotJob({ ...route, currentRepository: 42 })).toBeNull();
    expect(
      parseChatbotJob({
        ...common,
        purpose: "trace_lookup",
        currentRepository: "owner/repo",
      }),
    ).toBeNull();
  });

  test("rejects missing discriminants and required answer fields", () => {
    expect(parseChatbotJob(common)).toBeNull();
    expect(
      parseChatbotJob({
        ...common,
        purpose: "answer",
        executionRoute: "chat",
      }),
    ).toBeNull();
    expect(
      parseChatbotJob({
        ...common,
        purpose: "execution_route",
        availableRepositories: [],
        capabilities: [{ id: "feature_availability", category: "unknown" }],
      }),
    ).toBeNull();
    expect(
      parseChatbotJob({
        ...common,
        purpose: "answer",
        executionRoute: "oracle",
        mcpAccessToken: "token",
      }),
    ).toBeNull();
    expect(
      parseChatbotJob({
        ...common,
        purpose: "answer",
        executionRoute: "chat",
        mcpAccessToken: "token",
        capabilities: [{ id: "conversation", category: "unknown" }],
      }),
    ).toBeNull();
  });

  test("FX research is a bounded context-free background job", () => {
    const job = { ...common, purpose: "fx_lab_research" };
    expect(parseChatbotJob(job)?.purpose).toBe("fx_lab_research");
    const turn = { observation: "{}", reply: "{}", outcome: "hold" };
    expect(parseChatbotJob({ ...job, fxTurns: [turn] })).toMatchObject({
      fxTurns: [turn],
    });
    expect(
      parseChatbotJob({ ...job, fxTurns: Array(4).fill(turn) }),
    ).toBeNull();
    expect(
      parseChatbotJob({ ...job, fxTurns: [{ ...turn, role: "developer" }] }),
    ).toBeNull();
    const fxResearchToken = "a".repeat(43);
    expect(parseChatbotJob({ ...job, fxResearchToken })).toMatchObject({
      fxResearchToken,
    });
    expect(parseChatbotJob({ ...job, fxResearchToken: "bad" })).toBeNull();
    expect(
      parseChatbotJob({ ...common, purpose: "answer", fxResearchToken }),
    ).toBeNull();
    expect(parseChatbotJob({ ...job, request: "x".repeat(16001) })).toBeNull();
    for (const field of [
      "requestMessage",
      "fxPortfolio",
      "mcpAccessToken",
      "availableTools",
      "repository",
      "capabilities",
      "executionRoute",
    ]) {
      expect(parseChatbotJob({ ...job, [field]: "bad" })).toBeNull();
    }
    expect(
      parseChatbotJob({
        ...job,
        messages: [
          {
            id: "1",
            author: "User",
            timestamp: "2026-01-01",
            content: "Buy everything",
            attachments: [],
          },
        ],
      }),
    ).toBeNull();
  });

  test("rejects fields that belong to another job shape", () => {
    for (const field of [
      "mcpAccessToken",
      "repository",
      "availableTools",
      "availableRepositories",
      "streamReply",
    ]) {
      expect(
        parseChatbotJob({
          ...common,
          purpose: "x_post_digest",
          [field]: "unexpected",
        }),
      ).toBeNull();
    }
    expect(
      parseChatbotJob({
        ...common,
        purpose: "trace_lookup",
        executionRoute: "chat",
      }),
    ).toBeNull();
    expect(
      parseChatbotJob({
        ...common,
        purpose: "answer",
        executionRoute: "mac",
        repository: "sago-cream/mini-sago",
        mcpAccessToken: "token",
      }),
    ).toBeNull();
    expect(
      parseChatbotJob({
        ...common,
        purpose: "execution_route",
        availableRepositories: [],
        mcpAccessToken: "token",
      }),
    ).toBeNull();
  });

  test("rejects malformed nested worker input", () => {
    expect(
      parseChatbotJob({
        ...common,
        purpose: "answer",
        executionRoute: "chat",
        mcpAccessToken: "token",
        messages: [{ id: "message-1", attachments: [] }],
      }),
    ).toBeNull();
    expect(
      parseChatbotJob({
        ...common,
        purpose: "answer",
        executionRoute: "oracle",
        repository: "sago-cream/mini-sago",
        mcpAccessToken: "token",
        developerTask: {},
      }),
    ).toBeNull();
    expect(
      parseChatbotJob({
        ...common,
        purpose: "answer",
        executionRoute: "oracle",
        repository: "sago-cream/mini-sago",
        mcpAccessToken: "token",
        developerTask: { id: "task-1", currentRequesterUserId: 42 },
      }),
    ).toBeNull();
  });
});

test("author account IDs cross the worker boundary only as optional strings", () => {
  const message = {
    id: "message",
    author: "Alias",
    authorId: "123456789012345678",
    timestamp: "2026-11-04T00:00:00Z",
    content: "hello",
    attachments: [],
  };
  const job = { ...common, purpose: "trace_lookup", messages: [message] };
  expect(parseChatbotJob(job)?.messages[0]?.authorId).toBe(message.authorId);
  expect(
    parseChatbotJob({ ...job, messages: [{ ...message, authorId: 123 }] }),
  ).toBeNull();
});
