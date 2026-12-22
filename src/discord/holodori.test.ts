import { expect, test } from "bun:test";
import { handleHolodori } from "./holodori";

test("only the owner can mark a refill for native validation", async () => {
  const key = "holo:refill:" + "a".repeat(24);
  const click = {
    id: "10",
    token: "test",
    type: 3,
    application_id: "bot",
    channel_id: "1584891012839641249",
    member: { user: { id: "owner" } },
    data: { custom_id: key },
    message: {
      author: { id: "bot" },
      components: [
        {
          components: [
            { custom_id: key },
            { style: 5, url: "https://holodori.hsichen.dev/#live-budget" },
          ],
        },
      ],
    },
  };
  const replies: unknown[] = [];
  for (const owner of ["other", "owner"]) {
    expect(
      await handleHolodori(click, owner, async (_, options) =>
        replies.push(options.body),
      ),
    ).toBe(true);
  }
  expect(replies[0]).toMatchObject({ type: 4, data: { flags: 64 } });
  expect(replies[1]).toMatchObject({
    type: 7,
    data: {
      components: [
        {
          components: [
            { disabled: true, custom_id: "hd:" + "a".repeat(24) + ":owner:10" },
            { style: 5 },
          ],
        },
      ],
    },
  });
});
