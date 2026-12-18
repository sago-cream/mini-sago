import type { ServiceDestination } from "../service-subscriptions";
import type { XPost } from "../x-post-feed";

export type XEventReminder = {
  key: string;
  chapter?: number;
  endAt: string;
  content: string;
  delivered: string[];
};

export function collectEventReminders(
  saved: XEventReminder[],
  posts: XPost[],
  result: string,
  now: Date,
): XEventReminder[] {
  const entries = JSON.parse(result).summaries as Array<{
    id: string;
    eventEnd?: { name: string; endAt: string } | null;
  }>;
  const reminders = [...saved];
  for (const entry of entries) {
    const event = entry.eventEnd;
    if (event == null) continue;
    const post = posts.find(({ id }) => id === entry.id);
    if (
      !post ||
      typeof event.name !== "string" ||
      !event.name.trim() ||
      event.name.length > 200 ||
      !post.text.includes(event.name) ||
      typeof event.endAt !== "string" ||
      !/(?:Z|[+-]\d{2}:\d{2})$/u.test(event.endAt) ||
      !Number.isFinite(Date.parse(event.endAt))
    ) {
      throw new Error("Invalid X event end metadata.");
    }
    const endAt = new Date(event.endAt).toISOString();
    // Never turn old announcements into immediate or late reminders.
    if (Date.parse(endAt) - 3_600_000 <= now.getTime()) continue;
    const name = event.name.trim();
    const key = `${name.normalize("NFKC").replace(/\s/gu, "")}:${endAt}`;
    if (reminders.some((item) => item.key === key)) continue;
    const safeName = name
      .replace(/[@<>]/gu, "")
      .replace(/([\\`*_~\[\]])/gu, "\\$1");
    const time = new Intl.DateTimeFormat("zh-TW", {
      timeZone: "Asia/Taipei",
      dateStyle: "short",
      timeStyle: "short",
      hourCycle: "h23",
    }).format(new Date(endAt));
    reminders.push({
      key,
      endAt,
      delivered: [],
      content: `⏰ 活動結束前一小時提醒：「${safeName}」將於台灣時間 ${time} 結束。\n<https://fxtwitter.com/hololive_dreams/status/${post.id}>`,
    });
  }
  return reminders;
}

export async function sendDueEventReminders(
  state: { eventReminders?: XEventReminder[] },
  destinations: ServiceDestination[],
  now: Date,
  send: (destination: ServiceDestination, content: string) => Promise<void>,
  save: () => Promise<void>,
) {
  const failures: unknown[] = [];
  for (const reminder of state.eventReminders ?? []) {
    const end = Date.parse(reminder.endAt);
    if (now.getTime() < end - 3_600_000 || now.getTime() >= end) continue;
    for (const destination of destinations) {
      if (reminder.delivered.includes(destination.channelId)) continue;
      try {
        await send(destination, reminder.content);
        reminder.delivered.push(destination.channelId);
        await save();
      } catch (error) {
        failures.push(error);
      }
    }
  }
  // Keep keys until the event has ended so repeated promotion cannot requeue it.
  state.eventReminders = (state.eventReminders ?? []).filter(
    ({ endAt }) => Date.parse(endAt) > now.getTime(),
  );
  await save();
  if (failures.length)
    throw new AggregateError(
      failures,
      "X event reminder delivery failed; saved for retry.",
    );
}

export function eventMentionIds(
  channelId: string,
  setting = process.env.HOLODORI_REMINDER_MENTIONS,
) {
  const [channel, ...users] =
    setting?.split(",").map((value) => value.trim()) ?? [];
  return channel === channelId &&
    users.length <= 10 &&
    users.every((id) => /^\d{17,20}$/.test(id))
    ? [...new Set(users)]
    : [];
}

export function reconcileChapters(
  saved: XEventReminder[],
  schedule: {
    title: string;
    chapters: { chapter: number; endsAt: number }[];
  },
  now: Date,
): XEventReminder[] {
  const { title, chapters } = schedule;
  if (
    typeof title !== "string" ||
    !title.trim() ||
    title.length > 200 ||
    !Array.isArray(chapters) ||
    !chapters.length ||
    chapters.length > 64
  )
    throw Error("Invalid chapter schedule");
  const name = title.normalize("NFKC").replace(/\s/gu, "");
  const safeTitle = title
    .replace(/[@<>\r\n]/gu, "")
    .replace(/([\\`*_~\[\]])/gu, "\\$1");
  const reminders = saved.filter((item) => !item.chapter);
  for (const [index, row] of chapters.entries()) {
    if (
      row.chapter !== index + 1 ||
      !Number.isSafeInteger(row.endsAt) ||
      row.endsAt <= (chapters[index - 1]?.endsAt ?? 0)
    )
      throw Error("Invalid chapter deadline");
    const end = new Date(row.endsAt * 1000);
    if (end.getTime() <= now.getTime()) continue;
    const endAt = end.toISOString();
    const key = name + ":" + endAt;
    // A final chapter and its X announcement share a delivery checkpoint.
    const matches = saved.filter(
      (item) =>
        item.key === key ||
        (item.endAt === endAt && item.key.startsWith(name + "第")),
    );
    for (const match of matches) {
      const i = reminders.indexOf(match);
      if (i >= 0) reminders.splice(i, 1);
    }
    const time = new Intl.DateTimeFormat("zh-TW", {
      timeZone: "Asia/Taipei",
      dateStyle: "short",
      timeStyle: "short",
      hourCycle: "h23",
    }).format(end);
    const label =
      row.chapter === chapters.length ? "（最終章，活動同步結束）" : "";
    reminders.push({
      key,
      endAt,
      chapter: row.chapter,
      delivered: [...new Set(matches.flatMap((item) => item.delivered))],
      content: `⏰ 「${safeTitle}」第 ${row.chapter} 章${label}將於台灣時間 ${time} 結束，請把握最後一小時！`,
    });
  }
  return reminders;
}
