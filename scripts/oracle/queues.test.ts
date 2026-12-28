import { expect, test } from "bun:test";

test("queue report counts pending reposts alongside digest items without exposing posts", async () => {
  const source = await Bun.file(import.meta.dir + "/queues.js").text();
  const report = new Function(
    "Bun",
    "console",
    `return (async () => { ${source} })()`,
  );
  let output = "";
  const repost = {
    post: { id: "private-id", text: "private-content" },
    deliveredChannelIds: [],
  };
  await report(
    {
      file: (path: string) => ({
        json: async () => ({
          pendingPosts: path.includes("hololive")
            ? [{ dateKey: "2026-10-20" }]
            : [],
          pendingReposts: path.includes("gamer") ? undefined : [repost],
        }),
      }),
    },
    {
      log: (line: string) => {
        output = line;
      },
    },
  );
  const queues = JSON.parse(output);
  expect(queues["x-post"].pending).toBe(1);
  expect(queues["x-post-hololive-dreams"]).toMatchObject({
    pending: 2,
    awaitingEventAnalysis: 1,
    oldestDate: "2026-10-20",
  });
  expect(queues["gamer-forum"].pending).toBe(0);
  expect(output).not.toContain("private-");
});
