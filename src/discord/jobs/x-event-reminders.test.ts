import { expect, test } from "bun:test";
import {
  collectEventReminders,
  eventMentionIds,
  reconcileChapters,
  sendDueEventReminders,
} from "./x-event-reminders";
import type { XPost } from "../x-post-feed";
const posts: XPost[] = [
  {
    id: "123",
    url: "https://x.com/hololive_dreams/status/123",
    text: "イベント「聖夜」12/14 19:59まで",
    publishedAt: "2026-12-07T12:00:00Z",
  },
];
const result = (endAt = "2026-12-14T19:59:00+09:00") =>
  JSON.stringify({
    summaries: [{ id: "123", eventEnd: { name: "聖夜", endAt } }],
  });
const now = new Date("2026-12-07T12:00:00Z");
const destinations = [
  { guildId: "guild", channelId: "one" },
  { guildId: "guild", channelId: "two" },
];
test("deduplicates repeated announcements, converts JST to UTC and skips old or uncertain deadlines", () => {
  const saved = collectEventReminders([], posts, result(), now);
  expect(saved[0]?.endAt).toBe("2026-12-14T10:59:00.000Z");
  expect(collectEventReminders(saved, posts, result(), now)).toHaveLength(1);
  expect(saved[0]?.content).toContain("18:59");
  expect(
    collectEventReminders([], posts, result("2026-12-07T12:30:00Z"), now),
  ).toEqual([]);
  expect(
    collectEventReminders(
      [],
      posts,
      JSON.stringify({ summaries: [{ id: "123", eventEnd: null }] }),
      now,
    ),
  ).toEqual([]);
  expect(() =>
    collectEventReminders([], posts, result("2026-12-14T19:59:00"), now),
  ).toThrow();
  expect(() =>
    collectEventReminders(
      [],
      posts,
      JSON.stringify({
        summaries: [
          {
            id: "123",
            eventEnd: { name: "invented", endAt: "2026-12-14T10:59:00Z" },
          },
        ],
      }),
      now,
    ),
  ).toThrow();
});
test("sends at end minus one hour, checkpoints each destination, retries failures without repeating success", async () => {
  const state = {
    eventReminders: collectEventReminders([], posts, result(), now),
  };
  const sent: string[] = [];
  let fail = true;
  const send = async (destination: { channelId: string }) => {
    if (destination.channelId === "two" && fail) throw Error("offline");
    sent.push(destination.channelId);
  };
  let saves = 0;
  const save = async () => {
    saves++;
  };
  await sendDueEventReminders(
    state,
    destinations,
    new Date("2026-12-14T09:58:59Z"),
    send,
    save,
  );
  expect(sent).toEqual([]);
  await expect(
    sendDueEventReminders(
      state,
      destinations,
      new Date("2026-12-14T09:59:00Z"),
      send,
      save,
    ),
  ).rejects.toThrow("saved for retry");
  expect(state.eventReminders[0]?.delivered).toEqual(["one"]);
  fail = false;
  await sendDueEventReminders(
    state,
    destinations,
    new Date("2026-12-14T10:00:00Z"),
    send,
    save,
  );
  expect(sent).toEqual(["one", "two"]);
  await sendDueEventReminders(
    state,
    destinations,
    new Date("2026-12-14T10:01:00Z"),
    send,
    save,
  );
  expect(sent).toHaveLength(2);
  expect(saves).toBeGreaterThan(2);
  await sendDueEventReminders(
    state,
    destinations,
    new Date("2026-12-14T10:59:00Z"),
    send,
    save,
  );
  expect(state.eventReminders).toEqual([]);
});

test("chapter corrections replace stale deadlines and retain final event deliveries", () => {
  const saved = collectEventReminders([], posts, result(), now);
  saved[0]!.delivered = ["one"];
  const end = Date.parse(saved[0]!.endAt) / 1000;
  const schedule = {
    title: "聖夜",
    chapters: [
      { chapter: 1, endsAt: end - 86400 },
      { chapter: 2, endsAt: end },
    ],
  };
  const first = reconcileChapters(saved, schedule, now);
  expect(first).toHaveLength(2);
  expect(first[0]?.content).toContain("第 1 章");
  expect(first[1]?.content).toContain("最終章");
  expect(first[1]?.delivered).toEqual(["one"]);
  schedule.chapters[0]!.endsAt -= 60;
  const second = reconcileChapters(first, schedule, now);
  expect(second).toHaveLength(2);
  expect(second[0]?.endAt).not.toBe(first[0]?.endAt);
  expect(second[1]?.delivered).toEqual(["one"]);
  expect(reconcileChapters(second, schedule, new Date(end * 1000))).toEqual([]);
  expect(() =>
    reconcileChapters(
      second,
      { ...schedule, chapters: schedule.chapters.slice(1) },
      now,
    ),
  ).toThrow();
});
test("reminder users are restricted to their configured channel", () => {
  const ids = ["123456789012345678", "223456789012345678"];
  const setting = ["one", ...ids].join(",");
  expect(eventMentionIds("one", setting)).toEqual(ids);
  expect(eventMentionIds("two", setting)).toEqual([]);
  expect(eventMentionIds("one", setting + ",@everyone")).toEqual([]);
});
