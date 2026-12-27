import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MacFileSearch } from "./mac-files";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true })),
  );
});

describe("Mac file search", () => {
  test("matches all filename terms and returns metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "minisago-file-search-"));
    temporaryRoots.push(root);
    await mkdir(join(root, "Trips"));
    await writeFile(join(root, "Trips", "Kyushu plan.pdf"), "plan");
    await writeFile(join(root, "Trips", "Kyushu notes.txt"), "notes");
    const search = await MacFileSearch.create([root]);

    const matches = await search.search({
      query: "kyushu plan",
      extension: "pdf",
    });

    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      filename: "Kyushu plan.pdf",
      size: 4,
    });
    expect(matches[0]!.path).toEndWith("/Trips/Kyushu plan.pdf");
  });

  test("counts each path once before limiting results from overlapping roots", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "minisago-file-search-")),
    );
    temporaryRoots.push(root);
    const first = join(root, "a");
    const second = join(root, "b");
    for (const directory of [first, second]) {
      await mkdir(directory);
      await writeFile(join(directory, "notes.txt"), "notes");
    }
    const search = await MacFileSearch.create([root, first]);
    const query = "notes";
    const matches = await search.search({ query, limit: 2 });
    expect(matches.map((match) => match.path)).toEqual([
      join(first, "notes.txt"),
      join(second, "notes.txt"),
    ]);
    expect(await search.search({ query })).toEqual(matches);
    expect(await search.search({ query, root: first })).toEqual([matches[0]]);
    await expect(search.search({ query, root: second })).rejects.toThrow(
      "not allowed",
    );

    const disjoint = await MacFileSearch.create([second, first]);
    expect(await disjoint.search({ query })).toEqual([matches[1], matches[0]]);
  });

  test("skips hidden entries and symlinks", async () => {
    const root = await mkdtemp(join(tmpdir(), "minisago-file-search-"));
    temporaryRoots.push(root);
    await mkdir(join(root, ".secret"));
    await writeFile(join(root, ".secret", "budget.pdf"), "secret");
    await writeFile(join(root, "target.pdf"), "target");
    await symlink(join(root, "target.pdf"), join(root, "budget.pdf"));
    const search = await MacFileSearch.create([root]);

    expect(await search.search({ query: "budget" })).toEqual([]);
  });

  test("rejects roots outside the allowlist", async () => {
    const root = await mkdtemp(join(tmpdir(), "minisago-file-search-"));
    temporaryRoots.push(root);
    const search = await MacFileSearch.create([root]);

    await expect(
      search.search({ query: "notes", root: tmpdir() }),
    ).rejects.toThrow("not allowed");
  });
});
