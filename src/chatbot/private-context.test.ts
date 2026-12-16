import { expect, test } from "bun:test";
import { PrivateContext } from "./private-context";

test("private follow-ups are bounded by author, channel and time", () => {
  let now = 0;
  const context = new PrivateContext(() => now);
  context.remember(
    "c",
    "u",
    {
      id: "1",
      author: "U",
      timestamp: "",
      content: "private",
      attachments: [],
    },
    "answer",
  );
  expect(context.read("c", "u").map((m) => m.content)).toEqual([
    "private",
    "answer",
  ]);
  expect(context.read("c", "other")).toEqual([]);
  expect(context.read("other", "u")).toEqual([]);
  now += 90000;
  expect(context.read("c", "u")).toEqual([]);
});
