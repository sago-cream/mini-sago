import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaProcessor } from "./media";
import OpenAI from "openai";
import {
  ImageGenerator,
  apiImageGeneration,
  imageGenerationTool,
  DEFAULT_IMAGE_MODEL,
} from "./image-generation";
import { latestGeneratedImage } from "./generated-image";
import {
  prepareGeneratedArtifacts,
  prepareDeveloperImages,
} from "./outgoing-files";
import { addGuildEmojiFromMedia } from "../../../src/discord/api/emojis";
import { ChatbotMediaRegistry } from "../../../src/chatbot/media-assets";
import type { DiscordRequest } from "../../../src/discord/api/request";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jivsAAAAASUVORK5CYII=",
  "base64",
);
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "minisago-imagegen-test-"));
  roots.push(root);
  const outputs = join(root, "outputs");
  await mkdir(outputs);
  const registry = new ChatbotMediaRegistry();
  registry.put({
    mediaId: "source-emoji",
    filename: "wave.png",
    contentType: "image/png",
    bytes: png,
  });
  const commands: string[][] = [];
  const processor = await MediaProcessor.create(
    { version: 1, root, outputDirectory: outputs, attachments: [] },
    {
      mediaClient: {
        read: (id) => registry.read(id),
        write: async (media) => {
          registry.put(media);
        },
      },
      runner: async (command, args) => {
        commands.push([command, ...args]);
        if (command.endsWith("ffprobe"))
          return {
            stdout: JSON.stringify({
              streams: [
                {
                  codec_type: "video",
                  codec_name: "png",
                  width: 128,
                  height: 128,
                },
              ],
            }),
            stderr: "",
          };
        await writeFile(args.at(-1)!, png);
        return { stdout: "", stderr: "" };
      },
    },
  );
  return { root, outputs, processor, registry, commands };
}

test.each(["image", "emoji", "sticker"] as const)(
  "generation returns reusable %s media and automatically delivers it once",
  async (purpose) => {
    const f = await fixture();
    let references: string[] = [];
    const generator = new ImageGenerator(
      f.processor,
      f.root,
      f.outputs,
      async (input) => {
        references = input.imagePaths;
        expect(input.transparentBackground).toBe(purpose !== "image");
        expect(await readFile(input.imagePaths[0]!)).toEqual(png);
        return png;
      },
    );
    const result = await generator.generate({
      prompt: "Give this emoji a hat",
      mediaIds: ["source-emoji"],
      purpose,
    });
    expect(result.mediaId).toMatch(/^media-.*\.png$/);
    expect((await f.registry.read(result.mediaId)).bytes).toEqual(png);
    expect(await Bun.file(references[0]!).exists()).toBe(false);
    if (purpose !== "image") {
      const filter = f.commands.find((args) =>
        args.some((value) => value.includes("pad=")),
      )!;
      expect(filter.join(" ")).toContain(
        purpose === "emoji" ? "pad=128:128" : "pad=320:320",
      );
      expect(filter.join(" ")).toContain("color=0x00000000");
    }
    const delivered = await prepareGeneratedArtifacts(
      JSON.stringify({ reply: "Here is the edit", artifacts: [] }),
      f.outputs,
    );
    expect(delivered.files.map((file) => file.filename)).toEqual([
      result.mediaId,
    ]);
    expect(delivered.files[0]!.data).toBe(png.toString("base64"));
    expect(await latestGeneratedImage(f.outputs)).toBeUndefined();
    expect(
      (
        await prepareGeneratedArtifacts(
          JSON.stringify({ artifacts: [] }),
          f.outputs,
        )
      ).files,
    ).toEqual([]);
    if (purpose === "emoji") {
      const uploads: unknown[] = [];
      const uploaded = await addGuildEmojiFromMedia({
        destinationGuild: "guild",
        name: "edited_wave",
        media: await f.registry.read(result.mediaId),
        discordRequest: (async (path, options) => {
          if (path === "/users/@me/guilds")
            return [
              {
                id: "guild",
                name: "Shared",
                permissions: (1n << 43n).toString(),
              },
            ];
          uploads.push(options?.body);
          return { id: "123456789012345679", name: "edited_wave" };
        }) as DiscordRequest,
      });
      expect(uploaded.name).toBe("edited_wave");
      expect(uploads).toHaveLength(1);
      expect(JSON.stringify(uploads)).toContain(
        `data:image/png;base64,${png.toString("base64")}`,
      );
    }
  },
);

test("development responses attach the generated image without requiring Markdown and do not duplicate it", async () => {
  const f = await fixture();
  const generator = new ImageGenerator(
    f.processor,
    f.root,
    f.outputs,
    async () => png,
  );
  const result = await generator.generate({
    prompt: "Draw a mascot",
    mediaIds: [],
    purpose: "image",
  });
  const response = await prepareDeveloperImages(
    `Done.\n![Preview](<${join(f.outputs, result.mediaId)}>)`,
    f.root,
    f.outputs,
  );
  expect(response.files).toHaveLength(1);
  expect(response.files[0]!.filename).toBe(result.mediaId);
  expect(
    (await prepareDeveloperImages("Next turn", f.root, f.outputs)).files,
  ).toHaveLength(0);
});

test("failed generation does not create a receipt or procedural image", async () => {
  const f = await fixture();
  const generator = new ImageGenerator(
    f.processor,
    f.root,
    f.outputs,
    async () => {
      throw new Error("Generation refused");
    },
  );
  await expect(
    generator.generate({ prompt: "Generate", mediaIds: [], purpose: "image" }),
  ).rejects.toThrow("Generation refused");
  expect(await latestGeneratedImage(f.outputs)).toBeUndefined();
  await expect(
    generator.generate({
      prompt: "Generate",
      mediaIds: ["unknown"],
      purpose: "emoji",
    }),
  ).rejects.toThrow("unavailable");
});

test.each([false, true])(
  "image API authenticates generation/edit requests and preserves transparency (edit %s)",
  async (edit) => {
    const f = await fixture();
    const reference = join(f.root, "reference.png");
    await writeFile(reference, png);
    const requests: { url: string; body: unknown }[] = [];
    const client = new OpenAI({
      apiKey: "image-test-key",
      fetch: async (url, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer image-test-key",
        );
        requests.push({ url: String(url), body: init?.body });
        return Response.json({ data: [{ b64_json: png.toString("base64") }] });
      },
    });
    const result = await apiImageGeneration({
      apiKey: "image-test-key",
      client,
    })({
      prompt: "Make a happy emoji",
      imagePaths: edit ? [reference] : [],
      directory: f.root,
      transparentBackground: true,
    });
    expect(result).toEqual(png);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(
      `https://api.openai.com/v1/images/${edit ? "edits" : "generations"}`,
    );
    if (edit) {
      const body = requests[0]!.body as FormData;
      expect(body.get("model")).toBe(DEFAULT_IMAGE_MODEL);
      expect(body.get("background")).toBe("transparent");
      expect(body.get("output_format")).toBe("png");
      expect(await (body.get("image[]") as File).arrayBuffer()).toEqual(
        png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength),
      );
    } else {
      expect(JSON.parse(String(requests[0]!.body))).toMatchObject({
        model: DEFAULT_IMAGE_MODEL,
        background: "transparent",
        output_format: "png",
        n: 1,
      });
    }
  },
);

test("API failures, missing images, and oversized results cannot claim success or create receipts", async () => {
  for (const response of [
    Response.json(
      {
        error: { message: "Insufficient credits", type: "insufficient_quota" },
      },
      { status: 429 },
    ),
    Response.json({ data: [] }),
    Response.json({ data: [{ b64_json: "A".repeat(12 * 1024 * 1024) }] }),
  ]) {
    const f = await fixture();
    let calls = 0;
    const client = new OpenAI({
      apiKey: "image-test-key",
      fetch: async () => {
        calls++;
        return response;
      },
    });
    const tool = imageGenerationTool(
      new ImageGenerator(
        f.processor,
        f.root,
        f.outputs,
        apiImageGeneration({ apiKey: "image-test-key", client }),
      ),
    );
    expect(tool.parameters.properties).not.toHaveProperty("apiKey");
    expect(tool.parameters.properties).not.toHaveProperty("path");
    const result = await tool.call({ prompt: "Draw", purpose: "emoji" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ status: "unavailable" });
    expect(JSON.stringify(result)).not.toContain("image-test-key");
    expect(calls).toBe(1);
    expect(await latestGeneratedImage(f.outputs)).toBeUndefined();
  }
});

test("image API propagates cancellation", async () => {
  const controller = new AbortController();
  controller.abort(new Error("Request cancelled"));
  let called = false;
  const client = new OpenAI({
    apiKey: "test-key",
    fetch: async () => {
      called = true;
      return Response.json({});
    },
  });
  await expect(
    apiImageGeneration({ apiKey: "test-key", client })(
      {
        prompt: "Draw",
        imagePaths: [],
        directory: "/unused",
        transparentBackground: false,
      },
      controller.signal,
    ),
  ).rejects.toThrow("Request cancelled");
  expect(called).toBe(false);
});
