import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, test } from "bun:test";

import type { ChatAnswerJob } from "../../../contracts/worker-contract";
import type { MediaClient } from "./media-client";
import { prepareAttachments } from "./attachments";

const answerDefaults = {
  purpose: "answer",
  executionRoute: "chat",
  mcpAccessToken: "test-token",
} as const;

describe("chatbot attachment limits", () => {
  test("explains oversized attachments with the selected Chinese copy", async () => {
    const prepared = await prepareAttachments({
      ...answerDefaults,
      id: "job-large-file",
      requesterUserId: "test-user",
      channelId: "channel-1",
      requestMessageId: "message-1",
      request: "read this",
      messages: [
        {
          id: "message-1",
          author: "Hsi",
          timestamp: "2026-07-20T10:00:00.000Z",
          content: "notes",
          attachments: [
            {
              id: "attachment-large",
              filename: "huge.pdf",
              contentType: "application/pdf",
              size: 20 * 1024 * 1024 + 1,
              url: "https://cdn.discordapp.com/huge.pdf",
            },
          ],
        },
      ],
    });

    expect(prepared.ignored).toEqual([
      "附件 huge.pdf 超過 20 MB 我吃不下 換小一點的檔案吧",
    ]);
    await prepared.cleanup();
  });

  test.serial("extracts attachments for repository routing", async () => {
    const originalFetch = globalThis.fetch;
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return new Response("PikPak RSS select all");
    }) as unknown as typeof fetch;

    try {
      const prepared = await prepareAttachments({
        id: "route-with-attachment",
        requesterUserId: "owner",
        purpose: "execution_route",
        availableRepositories: [],
        channelId: "channel-1",
        requestMessageId: "message-1",
        request: "handle this",
        messages: [
          {
            id: "message-1",
            author: "Hsi",
            timestamp: "2026-07-20T10:00:00.000Z",
            content: "repository notes",
            attachments: [
              {
                id: "attachment-1",
                filename: "notes.txt",
                contentType: "text/plain",
                size: 5,
                url: "https://cdn.discordapp.com/notes.txt",
              },
            ],
          },
        ],
      });

      expect(fetched).toBe(true);
      expect(prepared.imagePaths).toEqual([]);
      expect(prepared.textBlocks).toEqual([
        "Attachment: notes.txt\nPikPak RSS select all",
      ]);
      await prepared.cleanup();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test.serial("ignores unsupported Word documents", async () => {
    const originalFetch = globalThis.fetch;
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return new Response("unused");
    }) as unknown as typeof fetch;

    try {
      const prepared = await prepareAttachments({
        ...answerDefaults,
        id: "answer-with-docx",
        requesterUserId: "test-user",
        channelId: "channel-1",
        requestMessageId: "message-1",
        request: "read this",
        messages: [
          {
            id: "message-1",
            author: "Hsi",
            timestamp: "2026-07-20T10:00:00.000Z",
            content: "document",
            attachments: [
              {
                id: "attachment-1",
                filename: "notes.docx",
                contentType:
                  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                size: 5,
                url: "https://cdn.discordapp.com/notes.docx",
              },
            ],
          },
        ],
      });

      expect(fetched).toBe(false);
      expect(prepared.textBlocks).toEqual([]);
      expect(prepared.ignored).toContain(
        "Attachment notes.docx: unsupported format; contents not read.",
      );
      await prepared.cleanup();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test.serial(
    "extracts text attachments and removes temporary files",
    async () => {
      const originalFetch = globalThis.fetch;
      const job: ChatAnswerJob = {
        ...answerDefaults,
        id: "job-1",
        requesterUserId: "test-user",
        channelId: "channel-1",
        requestMessageId: "message-2",
        request: "What is in the notes?",
        messages: [
          {
            id: "message-1",
            author: "Hsi",
            timestamp: "2026-07-20T10:00:00.000Z",
            content: "Here are the notes",
            attachments: [
              {
                id: "attachment-1",
                filename: "notes.txt",
                contentType: "text/plain",
                size: 19,
                url: "https://cdn.discordapp.com/notes.txt",
              },
            ],
          },
        ],
      };

      globalThis.fetch = (async () =>
        new Response("Ship next Friday.", {
          headers: { "Content-Length": "17" },
        })) as unknown as typeof fetch;

      try {
        const prepared = await prepareAttachments(job);
        expect(prepared.textBlocks).toEqual([
          "Attachment: notes.txt\nShip next Friday.",
        ]);
        const manifest = JSON.parse(
          await readFile(prepared.mediaManifestPath, "utf8"),
        );
        expect(manifest.attachments).toEqual([
          {
            id: "attachment-1",
            filename: "notes.txt",
            contentType: "text/plain",
            size: 17,
            storedFilename: "0-notes.txt",
          },
        ]);
        expect(prepared.imagePaths).toHaveLength(0);
        expect(prepared.ignored).toEqual([]);
        await prepared.cleanup();
        expect(access(prepared.directory)).rejects.toThrow();
        const taskRoot = await mkdtemp(join(tmpdir(), "minisago-task-inputs-"));
        try {
          const first = await prepareAttachments(
            job,
            undefined,
            undefined,
            taskRoot,
          );
          await first.cleanup();
          const second = await prepareAttachments(
            job,
            undefined,
            undefined,
            taskRoot,
          );
          await second.cleanup();
          expect(second.directory).not.toBe(first.directory);
          // A resumed conversation can still reference its previous input path.
          expect(
            await readFile(join(first.directory, "0-notes.txt"), "utf8"),
          ).toBe("Ship next Friday.");
          expect(
            await readFile(join(second.directory, "0-notes.txt"), "utf8"),
          ).toBe("Ship next Friday.");
        } finally {
          await rm(taskRoot, { recursive: true, force: true });
        }
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );

  test.serial("includes attachments on the triggering mention", async () => {
    const originalFetch = globalThis.fetch;
    const job: ChatAnswerJob = {
      ...answerDefaults,
      id: "job-2",
      requesterUserId: "test-user",
      channelId: "channel-1",
      requestMessageId: "message-2",
      request: "read this",
      requestMessage: {
        id: "message-2",
        author: "Hsi",
        timestamp: "2026-07-20T10:00:00.000Z",
        content: "@MiniSago read this",
        attachments: [
          {
            id: "attachment-2",
            filename: "request.txt",
            contentType: "text/plain",
            size: 15,
            url: "https://cdn.discordapp.com/request.txt",
          },
        ],
      },
      messages: [],
    };

    globalThis.fetch = (async () =>
      new Response("Mention context", {
        headers: { "Content-Length": "15" },
      })) as unknown as typeof fetch;

    try {
      const prepared = await prepareAttachments(job);
      expect(prepared.textBlocks).toEqual([
        "Attachment: request.txt\nMention context",
      ]);
      await prepared.cleanup();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test.serial(
    "downloads request attachments through the host media registry",
    async () => {
      const originalFetch = globalThis.fetch;
      let fetchedDirectly = false;
      globalThis.fetch = (async () => {
        fetchedDirectly = true;
        throw new Error("Discord CDN is unreachable from the worker");
      }) as unknown as typeof fetch;
      const reads: string[] = [];
      const mediaClient: MediaClient = {
        read: async (mediaId) => {
          reads.push(mediaId);
          return {
            mediaId,
            filename: "image.png",
            contentType: "image/webp",
            bytes: new TextEncoder().encode("webp"),
          };
        },
        write: async () => undefined,
      };

      try {
        const prepared = await prepareAttachments(
          {
            ...answerDefaults,
            id: "job-host-media",
            requesterUserId: "test-user",
            channelId: "channel-1",
            requestMessageId: "message-1",
            request: "make this a sticker",
            requestMessage: {
              id: "message-1",
              author: "Hsi",
              timestamp: "2026-08-27T13:43:30.535Z",
              content: "make this a sticker",
              attachments: [
                {
                  id: "attachment-webp",
                  filename: "image.png",
                  contentType: "image/webp",
                  size: 4,
                  url: "https://cdn.discordapp.com/expired-image.png",
                },
              ],
            },
            messages: [],
          },
          undefined,
          mediaClient,
        );

        expect(reads).toEqual(["attachment-webp"]);
        expect(fetchedDirectly).toBe(false);
        expect(prepared.imagePaths.map((path) => basename(path))).toEqual([
          "0-image.webp",
        ]);
        expect(prepared.ignored).toEqual([]);
        const manifest = JSON.parse(
          await readFile(prepared.mediaManifestPath, "utf8"),
        );
        expect(manifest.attachments).toEqual([
          {
            id: "attachment-webp",
            filename: "image.png",
            contentType: "image/webp",
            size: 4,
            storedFilename: "0-image.webp",
          },
        ]);
        await prepared.cleanup();
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );

  test.serial(
    "downloads video into the request-local media manifest",
    async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response("video", {
          headers: { "Content-Length": "5" },
        })) as unknown as typeof fetch;

      try {
        const prepared = await prepareAttachments({
          ...answerDefaults,
          id: "job-video",
          requesterUserId: "test-user",
          channelId: "channel-1",
          requestMessageId: "message-video",
          request: "make a clip",
          messages: [
            {
              id: "message-video",
              author: "Hsi",
              timestamp: "2026-08-08T00:00:00.000Z",
              content: "clip this",
              attachments: [
                {
                  id: "attachment-video",
                  filename: "source.mp4",
                  contentType: "video/mp4",
                  size: 5,
                  url: "https://cdn.discordapp.com/source.mp4",
                },
              ],
            },
          ],
        });

        expect(prepared.imagePaths).toEqual([]);
        const manifest = JSON.parse(
          await readFile(prepared.mediaManifestPath, "utf8"),
        );
        expect(manifest.attachments).toEqual([
          {
            id: "attachment-video",
            filename: "source.mp4",
            contentType: "video/mp4",
            size: 5,
            storedFilename: "0-source.mp4",
          },
        ]);
        expect(manifest.outputDirectory).toBe(prepared.outputsDirectory);
        await prepared.cleanup();
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );

  test.serial(
    "includes replied-to images with missing or modern MIME types",
    async () => {
      const originalFetch = globalThis.fetch;
      const job: ChatAnswerJob = {
        ...answerDefaults,
        id: "job-images",
        requesterUserId: "test-user",
        channelId: "channel-1",
        requestMessageId: "message-2",
        request: "read the image above",
        requestMessage: {
          id: "message-2",
          author: "Hsi",
          timestamp: "2026-07-20T10:00:00.000Z",
          content: "read the image above",
          attachments: [],
          referencedMessage: {
            id: "message-1",
            author: "Hsi",
            timestamp: "2026-07-20T09:59:00.000Z",
            content: "screenshots",
            attachments: [
              {
                id: "attachment-webp",
                filename: "diagram.webp",
                contentType: "image/webp",
                size: 4,
                url: "https://cdn.discordapp.com/diagram.webp",
              },
              {
                id: "attachment-gif",
                filename: "capture.gif",
                size: 4,
                url: "https://cdn.discordapp.com/capture.gif",
              },
            ],
          },
        },
        messages: Array.from({ length: 10 }, (_, index) => ({
          id: `history-${index}`,
          author: "Someone",
          timestamp: `2026-07-19T10:00:${String(index).padStart(2, "0")}.000Z`,
          content: "older image",
          attachments: [
            {
              id: `history-image-${index}`,
              filename: `history-${index}.png`,
              contentType: "image/png",
              size: 4,
              url: `https://cdn.discordapp.com/history-${index}.png`,
            },
          ],
        })),
      };

      globalThis.fetch = (async () =>
        new Response("data", {
          headers: { "Content-Length": "4" },
        })) as unknown as typeof fetch;

      try {
        const prepared = await prepareAttachments(job);
        expect(
          prepared.imagePaths.map((path) => path.split("/").at(-1)),
        ).toEqual([
          "0-diagram.webp",
          "1-capture.gif",
          "2-history-9.png",
          "3-history-8.png",
          "4-history-7.png",
          "5-history-6.png",
          "6-history-5.png",
          "7-history-4.png",
          "8-history-3.png",
          "9-history-2.png",
        ]);
        expect(prepared.ignored).toEqual([
          "2 attachment(s) not downloaded: 10-file limit.",
        ]);
        await prepared.cleanup();
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );

  test.serial(
    "stops before downloading when the request is cancelled",
    async () => {
      const originalFetch = globalThis.fetch;
      let fetched = false;
      globalThis.fetch = (async () => {
        fetched = true;
        return new Response("unused");
      }) as unknown as typeof fetch;
      const controller = new AbortController();
      controller.abort();

      try {
        await expect(
          prepareAttachments(
            {
              ...answerDefaults,
              id: "job-cancelled",
              requesterUserId: "test-user",
              channelId: "channel-1",
              requestMessageId: "message-1",
              request: "read this",
              messages: [
                {
                  id: "message-1",
                  author: "Hsi",
                  timestamp: "2026-07-20T10:00:00.000Z",
                  content: "notes",
                  attachments: [
                    {
                      id: "attachment-1",
                      filename: "notes.txt",
                      contentType: "text/plain",
                      size: 5,
                      url: "https://cdn.discordapp.com/notes.txt",
                    },
                  ],
                },
              ],
            },
            controller.signal,
          ),
        ).rejects.toThrow();
        expect(fetched).toBe(false);
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );
});

test.serial(
  "routing and chat prepare the same forwarded reply image and document context",
  async () => {
    const { toChatbotMessage } =
      await import("../../../src/chatbot/chatbot-context");
    const { buildPromptPlan } = await import("../prompts");
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jivsAAAAASUVORK5CYII=",
      "base64",
    );
    const requestMessage = toChatbotMessage({
      id: "request",
      channel_id: "channel",
      content: "<@bot> pr",
      timestamp: "2026-10-17T00:00:00Z",
      referenced_message: {
        id: "forward",
        channel_id: "channel",
        timestamp: "2026-10-17T00:00:00Z",
        message_snapshots: [
          {
            message: {
              timestamp: "2026-10-14T00:00:00Z",
              content: "這邊要加一個全選的勾勾",
              attachments: [
                {
                  id: "picture",
                  filename: "image.png",
                  content_type: "image/png",
                  size: png.length,
                  url: "https://cdn.discordapp.com/image.png",
                },
                {
                  id: "document",
                  filename: "notes.txt",
                  content_type: "text/plain",
                  size: 18,
                  url: "https://cdn.discordapp.com/notes.txt",
                },
              ],
            },
          },
        ],
      },
    });
    const base = {
      id: "forward-route",
      requesterUserId: "owner",
      channelId: "channel",
      requestMessageId: "request",
      request: "pr",
      requestMessage,
      messages: Array.from({ length: 12 }, (_, i) => ({
        id: `noise-${i}`,
        author: "User",
        timestamp: "2026-10-17T00:00:00Z",
        content: "pr for mini-sago",
        attachments: [
          {
            id: `noise-${i}`,
            filename: `noise-${i}.png`,
            size: png.length,
            url: `https://cdn.discordapp.com/noise-${i}.png`,
          },
        ],
      })),
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) =>
      String(input).endsWith("notes.txt")
        ? new Response("PikPak RSS select all")
        : new Response(png)) as unknown as typeof fetch;
    try {
      for (const purpose of ["execution_route", "answer"] as const) {
        const job =
          purpose === "execution_route"
            ? {
                ...base,
                purpose,
                availableRepositories: [
                  "owner/pikpak-rss-manager",
                  "owner/mini-sago",
                ],
              }
            : { ...base, ...answerDefaults };
        const prepared = await prepareAttachments(job);
        try {
          expect(prepared.imagePaths).toHaveLength(9);
          expect(prepared.ignored).toContain(
            "4 attachment(s) not downloaded: 10-file limit.",
          );
          expect(await readFile(prepared.imagePaths[0]!)).toEqual(png);
          expect(basename(prepared.imagePaths[0]!)).toBe("0-image.png");
          expect(prepared.textBlocks).toEqual([
            "Attachment: notes.txt\nPikPak RSS select all",
          ]);
          const plan = buildPromptPlan(
            job,
            prepared.textBlocks,
            prepared.ignored,
          );
          expect(plan.context).toContain(
            "[Forwarded message]\\n這邊要加一個全選的勾勾",
          );
          expect(plan.context).toContain(
            "<extracted_attachments>\nAttachment: notes.txt\nPikPak RSS select all\n</extracted_attachments>",
          );
          expect(plan.developerInstructions).not.toContain(
            "PikPak RSS select all",
          );
        } finally {
          await prepared.cleanup();
        }
      }
      const skipped = await prepareAttachments({
        ...base,
        purpose: "social_action",
        availableTools: [],
        socialActionCandidateMessageIds: [],
      });
      expect(skipped.imagePaths).toEqual([]);
      expect(skipped.textBlocks).toEqual([]);
      await skipped.cleanup();
    } finally {
      globalThis.fetch = originalFetch;
    }
  },
);
