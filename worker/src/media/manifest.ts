import { realpath } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { z } from "zod";
export const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const manifestSchema = z.object({
  version: z.literal(1),
  root: z.string().min(1),
  outputDirectory: z.string().min(1),
  attachments: z
    .array(
      z.object({
        id: z.string().min(1).max(100),
        filename: z.string().min(1).max(255),
        contentType: z.string().max(100).optional(),
        size: z.number().int().nonnegative().max(MAX_INPUT_BYTES),
        storedFilename: z.string().min(1).max(255),
      }),
    )
    .max(10),
});

export type MediaManifest = z.infer<typeof manifestSchema>;

export function inside(root: string, candidate: string) {
  const pathFromRoot = relative(root, candidate);
  return (
    pathFromRoot === "" ||
    (!pathFromRoot.startsWith("..") && !isAbsolute(pathFromRoot))
  );
}

export async function resolveManifest(
  value: unknown,
  kind: "Media" | "Python",
) {
  const manifest = manifestSchema.parse(value);
  const root = await realpath(manifest.root);
  const outputDirectory = await realpath(manifest.outputDirectory);
  if (!inside(root, outputDirectory))
    throw new Error(kind + " output folder is outside the request root.");
  return { ...manifest, root, outputDirectory };
}
