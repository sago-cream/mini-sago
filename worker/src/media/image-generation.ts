import OpenAI, { toFile } from "openai";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { MediaProcessor } from "./media";
import { recordGeneratedImage } from "./generated-image";
import type { ChatLocalTool } from "../openai-chat";

export const IMAGE_GENERATION_TIMEOUT_MS = 240_000;
export const imageGenerationSchema = {
  prompt: z.string().trim().min(1).max(8_000),
  mediaIds: z.array(z.string().trim().min(1).max(200)).max(5).default([]),
  purpose: z.enum(["image", "emoji", "sticker"]).default("image"),
  transparentBackground: z.boolean().optional(),
};
const schema = z.object(imageGenerationSchema).strict();
export type ImageGenerationInput = z.infer<typeof schema>;
export type ImageGenerationRunner = (
  input: {
    prompt: string;
    imagePaths: string[];
    directory: string;
    transparentBackground: boolean;
  },
  signal?: AbortSignal,
) => Promise<Uint8Array>;

export const DEFAULT_IMAGE_MODEL = "gpt-image-2.6-flare";
export const IMAGE_GENERATION_DESCRIPTION =
  "Generate an image from a prompt or edit referenced request-local images. Supply mediaIds from attachments, avatars, read_guild_emoji, or prior media outputs; omit them for a new image. Uses the OpenAI Image API. purpose emoji creates a transparent 128×128 PNG under 256 KiB; sticker creates a transparent 320×320 PNG under 512 KiB. transparentBackground overrides the purpose default. Editing produces a still image and preserves the source. Returns a reusable mediaId for add_guild_expression and subsequent edits. The host automatically attaches the latest generated result to the Discord answer. Do not claim success without a complete result, and do not add or replace an expression unless explicitly requested.";

/** API credentials stay in the worker; only reference image bytes leave the host. */
export function apiImageGeneration(options: {
  apiKey: string;
  model?: string;
  client?: OpenAI;
  onUsage?: (
    usage: import("../../../contracts/worker-contract").ApiUsage,
  ) => void;
}): ImageGenerationRunner {
  const client = options.client ?? new OpenAI({ apiKey: options.apiKey });
  return async (input, signal) => {
    const requestSignal = AbortSignal.any([
      ...(signal ? [signal] : []),
      AbortSignal.timeout(IMAGE_GENERATION_TIMEOUT_MS),
    ]);
    requestSignal.throwIfAborted();
    const body = {
      model: options.model ?? DEFAULT_IMAGE_MODEL,
      prompt: input.prompt,
      n: 1,
      output_format: "png" as const,
      background: input.transparentBackground
        ? ("transparent" as const)
        : ("auto" as const),
    };
    const requestOptions = { signal: requestSignal, maxRetries: 0 };
    const start = Date.now();
    const result = await (
      input.imagePaths.length
        ? client.images.edit(
            {
              ...body,
              image: await Promise.all(
                input.imagePaths.map(async (path, index) =>
                  toFile(await readFile(path), `reference-${index}.png`, {
                    type: "image/png",
                  }),
                ),
              ),
            },
            requestOptions,
          )
        : client.images.generate(body, requestOptions)
    ).catch((error) => {
      options.onUsage?.({
        service: "images",
        tool: "generate_image",
        model: body.model,
        failed: true,
        ms: Date.now() - start,
      });
      throw error;
    });
    options.onUsage?.({
      service: "images",
      tool: "generate_image",
      model: body.model,
      failed: false,
      ms: Date.now() - start,
      input: result.usage?.input_tokens,
      imageInput: result.usage?.input_tokens_details?.image_tokens,
      output: result.usage?.output_tokens,
    });
    requestSignal.throwIfAborted();
    const encoded = result.data?.[0]?.b64_json;
    if (result.data?.length !== 1 || !encoded)
      throw new Error("Image generation returned no image.");
    if (encoded.length > Math.ceil((8 * 1024 * 1024) / 3) * 4)
      throw new Error("Generated image exceeds the 8 MB delivery limit.");
    const bytes = Buffer.from(encoded, "base64");
    if (!bytes.length || bytes.length > 8 * 1024 * 1024)
      throw new Error("Generated image exceeds the 8 MB delivery limit.");
    return bytes;
  };
}

export function imageGenerationTool(generator: ImageGenerator): ChatLocalTool {
  return {
    name: "minisago_media__generate_image",
    traceName: "generate_image",
    description: IMAGE_GENERATION_DESCRIPTION,
    parameters: z.toJSONSchema(schema, { target: "draft-7" }),
    async call(args, signal) {
      try {
        const result = {
          status: "complete",
          ...(await generator.generate(schema.parse(args), signal)),
        };
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch {
        signal?.throwIfAborted();
        const result = {
          status: "unavailable",
          error:
            "Image generation failed. Check the request and worker's OpenAI Image API access.",
        };
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
          isError: true,
        };
      }
    },
  };
}

export class ImageGenerator {
  constructor(
    private readonly processor: MediaProcessor,
    private readonly root: string,
    private readonly outputDirectory: string,
    private readonly runner: ImageGenerationRunner,
  ) {}

  async generate(value: ImageGenerationInput, signal?: AbortSignal) {
    const input = schema.parse(value);
    signal?.throwIfAborted();
    const directory = await mkdtemp(join(this.root, "image-generation-"));
    try {
      let totalBytes = 0;
      const imagePaths: string[] = [];
      for (const mediaId of input.mediaIds) {
        signal?.throwIfAborted();
        const source = await this.processor.download(mediaId);
        if (
          !source.contentType?.startsWith("image/") &&
          !/\.(?:png|jpe?g|webp|gif)$/iu.test(source.filename)
        )
          throw new Error("Image references must be raster images.");
        totalBytes += source.size;
        if (totalBytes > 40 * 1024 * 1024)
          throw new Error("Image references exceed 40 MB.");
        const normalized = await this.processor.transformImage({
          mediaId,
          format: "png",
          fit: "contain",
          rotate: 0,
          quality: 100,
        });
        const image = await this.processor.download(normalized.mediaId);
        const path = join(directory, `reference-${imagePaths.length}.png`);
        await Bun.write(path, await readFile(image.path));
        imagePaths.push(path);
      }
      signal?.throwIfAborted();
      const transparentBackground =
        input.transparentBackground ?? input.purpose !== "image";
      const bytes = await this.runner(
        { prompt: input.prompt, imagePaths, directory, transparentBackground },
        signal,
      );
      signal?.throwIfAborted();
      const generated = await this.processor.importImage(bytes);
      const result =
        input.purpose === "image"
          ? generated
          : await this.processor.expressionImage(
              generated.mediaId,
              input.purpose,
            );
      await recordGeneratedImage(this.outputDirectory, result.mediaId);
      return {
        ...result,
        contentType: "image/png",
        purpose: input.purpose,
        ...(input.purpose !== "image"
          ? {
              width: input.purpose === "emoji" ? 128 : 320,
              height: input.purpose === "emoji" ? 128 : 320,
            }
          : {}),
      };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
