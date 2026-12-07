import {
  discordContextFixtures,
  forwardedFilesFixture,
} from "../../contracts/test-fixtures/discord-context";
import { toChatbotMessage } from "./chatbot-context";
import { expect, test } from "bun:test";
import { jevRequest, routeWithJev } from "./jev-routing";
import type { ExecutionRouteJob } from "../../contracts/worker-contract";
const job: ExecutionRouteJob = {
  id: "route-test",
  purpose: "execution_route",
  requesterUserId: "owner",
  channelId: "channel",
  requestMessageId: "message",
  request: "yo",
  requestMessage: {
    id: "message",
    role: "user",
    author: "Owner",
    timestamp: "2026-09-20T00:00:00Z",
    content: "yo",
    attachments: [],
  },
  messages: [],
  capabilities: [],
  availableRepositories: ["sago-cream/mini-sago"],
  chatbotRepository: "sago-cream/mini-sago",
};
function response(route: string, confidence = 1) {
  return {
    model: "jev",
    usage: { input_tokens: 1, output_tokens: 1 },
    answers: {
      route: {
        type: "choice",
        choice: route,
        confidence,
        probabilities: { chat: 1, mac: 0, oracle: 0 },
      },
    },
  };
}
test.each([
  "open another t3 linked dev thread to work on next.js version update",
  "open another thread to fix memory access",
  "另開討論串修正記憶存取",
])(
  "separate coding threads use the repository-aware router: %s",
  async (request) => {
    let called = false;
    expect(
      await routeWithJev(
        {
          ...job,
          request,
          currentRepository: "sago-cream/mini-sago",
        },
        {
          apiKey: "test",
          fetch: async () => {
            called = true;
            return Response.json(response("chat"));
          },
        },
      ),
    ).toBeUndefined();
    expect(called).toBe(false);
  },
);

test("Jev accepts confident chat/Mac and falls back for uncertain, repository, malformed, and failed routing", async () => {
  for (const route of ["chat", "mac"]) {
    const result = await routeWithJev(job, {
      apiKey: "test",
      fetch: async () => Response.json(response(route)),
    });
    expect(JSON.parse(result!).route).toBe(route);
  }
  for (const value of [
    response("chat", 0.7),
    response("oracle"),
    response("invalid"),
    {},
  ]) {
    expect(
      await routeWithJev(job, {
        apiKey: "test",
        fetch: async () => Response.json(value),
      }),
    ).toBeUndefined();
  }
  expect(
    await routeWithJev(job, {
      apiKey: "test",
      fetch: async () => {
        throw new Error("timeout");
      },
    }),
  ).toBeUndefined();
  expect(
    await routeWithJev(job, {
      apiKey: "",
      fetch: async () => {
        throw new Error("must not call");
      },
    }),
  ).toBeUndefined();
});

test("compact routing retains follow-up context without message identifiers", () => {
  const request = jevRequest({
    ...job,
    request: "send this from my Mac",
    requestMessage: {
      ...job.requestMessage!,
      referencedMessage: {
        ...job.requestMessage!,
        content: "Use the PDF in Downloads",
      },
    },
    messages: [{ ...job.requestMessage!, content: "The file is on my Mac" }],
  });
  const state = JSON.stringify(request.state);
  expect(state).toContain("Use the PDF in Downloads");
  expect(state).toContain("The file is on my Mac");
  expect(state).not.toContain("2026-09-20");
  expect(Object.keys(request.questions)).toEqual(["route"]);
});

test("Jev retains current forwarded text and leaves attachment decisions to the Codex router", async () => {
  const forwarded = {
    ...job.requestMessage!,
    content: "pr\n[Forwarded message]\nPikPak RSS select all",
  };
  expect(
    JSON.stringify(jevRequest({ ...job, requestMessage: forwarded }).state),
  ).toContain("PikPak RSS select all");
  const image = {
    id: "image",
    filename: "image.png",
    size: 3,
    url: "https://cdn.discordapp.com/image.png",
  };
  const attached = { ...forwarded, attachments: [image] };
  let calls = 0;
  for (const context of [
    { requestMessage: attached, messages: [] },
    {
      requestMessage: { ...forwarded, referencedMessage: attached },
      messages: [],
    },
    { requestMessage: forwarded, messages: [attached] },
  ]) {
    expect(
      await routeWithJev(
        { ...job, ...context },
        {
          apiKey: "test",
          fetch: async () => {
            calls++;
            return Response.json(response("chat"));
          },
        },
      ),
    ).toBeUndefined();
  }
  expect(calls).toBe(0);
  expect(jevRequest(job).questions).not.toHaveProperty("repository");
});

test.each(discordContextFixtures)(
  "preserves $name in the routing API payload",
  async ({ message, markers }) => {
    let sent = "";
    const result = await routeWithJev(
      {
        ...job,
        request: message.content ?? "",
        requestMessage: toChatbotMessage(message),
      },
      {
        apiKey: "test",
        fetch: async (_url, init) => {
          sent = String(init.body);
          return Response.json(response("chat"));
        },
      },
    );
    expect(result).toBeDefined();
    for (const marker of markers) expect(sent).toContain(marker);
  },
);

test("forwarded files select the attachment-aware route", async () => {
  let called = false;
  expect(
    await routeWithJev(
      { ...job, requestMessage: toChatbotMessage(forwardedFilesFixture) },
      {
        apiKey: "test",
        fetch: async () => {
          called = true;
          return Response.json(response("chat"));
        },
      },
    ),
  ).toBeUndefined();
  expect(called).toBe(false);
});
