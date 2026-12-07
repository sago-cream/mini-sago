import type { ServiceDestination } from "../service-subscriptions";
import type { XPost } from "../x-post-feed";

export type XEventReminder = {
  key: string;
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
