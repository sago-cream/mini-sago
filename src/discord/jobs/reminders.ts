import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { Cron } from "croner";
import { writeJsonFile } from "./job-utils";

const DEFAULT_STATE_FILE = ".data/reminders.json";
const LEGACY_DEFAULT_TIMEZONE = "Asia/Taipei";
const CHECK_INTERVAL_MS = 15_000;
const FAILED_ATTEMPT_BACKOFF_MS = 60_000;
const MAX_REMINDERS_PER_USER = 50;

export type Reminder = {
  id: string;
  requesterUserId: string;
  channelId: string;
  content: string;
  createdAt: string;
  nextRunAt: string;
  cron?: string;
  timezone?: string;
  skipIfImagePosted?: { threadId: string; userId: string };
};

export function formatReminderMessage(reminder: Reminder) {
  const prefix = reminder.skipIfImagePosted ? "" : "⏰ ";
  return `<@${reminder.requesterUserId}> ${prefix}${reminder.content}`;
}

type ReminderState = {
  version: 1;
  reminders: Reminder[];
};

type ReminderSchedulerOptions = {
  stateFile: string;
  post: (reminder: Reminder) => Promise<void>;
  now?: () => Date;
  schedule?: (
    task: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
};

type CreateReminderInput = {
  requesterUserId: string;
  channelId: string;
  content: string;
  runAt?: string;
  cron?: string;
  timezone?: string;
};

type EditReminderInput = {
  channelId: string;
  reminderId: string;
  content?: string;
  runAt?: string;
  cron?: string;
  timezone?: string;
};

function cronNextRun(pattern: string, timezone: string, from: Date) {
  const cron = new Cron(pattern, {
    mode: "5-part",
    paused: true,
    timezone,
  });
  const nextRun = cron.nextRun(from);
  cron.stop();

  if (!nextRun) {
    throw new Error("The cron expression has no future run.");
  }
  return nextRun;
}

function ensureTimezone(timezone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
  } catch {
    throw new Error(`Invalid IANA timezone: ${timezone}`);
  }
}

function parseState(value: unknown): ReminderState {
  if (!value || typeof value !== "object") {
    throw new Error("Reminder state must be an object.");
  }
  const state = value as Partial<ReminderState>;
  if (state.version !== 1 || !Array.isArray(state.reminders)) {
    throw new Error("Unsupported reminder state.");
  }

  const valid = state.reminders.every((item) => {
    if (!item || typeof item !== "object") return false;
    const reminder = item as Partial<Reminder>;
    return (
      typeof reminder.id === "string" &&
      typeof reminder.requesterUserId === "string" &&
      typeof reminder.channelId === "string" &&
      typeof reminder.content === "string" &&
      typeof reminder.createdAt === "string" &&
      typeof reminder.nextRunAt === "string" &&
      Number.isFinite(Date.parse(reminder.nextRunAt)) &&
      (reminder.cron === undefined || typeof reminder.cron === "string") &&
      (reminder.timezone === undefined || typeof reminder.timezone === "string")
    );
  });
  if (!valid) throw new Error("Invalid saved reminder.");
  return { version: 1, reminders: state.reminders };
}

function parseSchedule(
  input: CreateReminderInput | EditReminderInput,
  now: Date,
  current?: Reminder,
) {
  const timezone =
    input.timezone?.trim() ||
    (input.cron && current
      ? current.timezone || LEGACY_DEFAULT_TIMEZONE
      : undefined);
  let nextRun: Date;
  if (input.cron) {
    if (!timezone) {
      throw new Error("Recurring reminders require an IANA timezone.");
    }
    ensureTimezone(timezone);
    nextRun = cronNextRun(input.cron.trim(), timezone, now);
  } else {
    if (timezone) ensureTimezone(timezone);
    nextRun = new Date(input.runAt!);
    if (!Number.isFinite(nextRun.getTime())) {
      throw new Error("runAt must be an ISO 8601 timestamp with an offset.");
    }
    if (!/(?:Z|[+-]\d{2}:\d{2})$/u.test(input.runAt!)) {
      throw new Error("runAt must include Z or a UTC offset.");
    }
    if (nextRun.getTime() <= now.getTime()) {
      throw new Error("runAt must be in the future.");
    }
  }

  return {
    nextRunAt: nextRun.toISOString(),
    ...(input.cron ? { cron: input.cron.trim() } : {}),
    ...(timezone ? { timezone } : {}),
  };
}
export class ReminderScheduler {
  private reminders: Reminder[] = [];
  private generation = 0;
  private running = false;
  private started?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private operation = Promise.resolve();
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly failedAttempts = new Map<string, number>();
  private readonly now: () => Date;
  private readonly schedule: NonNullable<ReminderSchedulerOptions["schedule"]>;

  constructor(private readonly options: ReminderSchedulerOptions) {
    this.now = options.now ?? (() => new Date());
    this.schedule = options.schedule ?? setTimeout;
  }

  start() {
    if (this.running) return this.started!;
    this.running = true;
    const generation = ++this.generation;
    const loaded = this.started ?? this.load();
    this.started = loaded
      .then(() => this.scheduleNextTick(generation))
      .catch((error) => {
        this.running = false;
        this.started = undefined;
        throw error;
      });
    return this.started;
  }

  stop() {
    this.running = false;
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  async create(input: CreateReminderInput) {
    await this.start();
    return this.runExclusive(async () => {
      const content = input.content.trim();
      if (!content || content.length > 1_500) {
        throw new Error("Reminder content must be 1–1500 characters.");
      }
      if (Boolean(input.runAt) === Boolean(input.cron)) {
        throw new Error("Provide exactly one of runAt or cron.");
      }
      if (
        this.reminders.filter(
          (reminder) => reminder.requesterUserId === input.requesterUserId,
        ).length >= MAX_REMINDERS_PER_USER
      ) {
        throw new Error(
          `Each user may have at most ${MAX_REMINDERS_PER_USER} reminders.`,
        );
      }

      const now = this.now();
      const reminder: Reminder = {
        id: randomUUID(),
        requesterUserId: input.requesterUserId,
        channelId: input.channelId,
        content,
        createdAt: now.toISOString(),
        ...parseSchedule(input, now),
      };
      const reminders = [...this.reminders, reminder];
      await this.write(reminders);
      this.reminders = reminders;
      return reminder;
    });
  }

  async list(channelId: string) {
    await this.start();
    return this.reminders
      .filter((reminder) => reminder.channelId === channelId)
      .sort((a, b) => Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt))
      .map((reminder) => ({ ...reminder }));
  }

  async edit(input: EditReminderInput) {
    await this.start();
    return this.forReminder(input.reminderId, () =>
      this.runExclusive(async () => {
        const index = this.reminders.findIndex(
          (reminder) =>
            reminder.id === input.reminderId &&
            reminder.channelId === input.channelId,
        );
        if (index < 0) return undefined;

        const current = this.reminders[index]!;
        const content = input.content?.trim();
        if (
          input.content !== undefined &&
          (!content || content.length > 1_500)
        ) {
          throw new Error("Reminder content must be 1–1500 characters.");
        }
        if (!content && !input.runAt && !input.cron) {
          throw new Error("Provide content, runAt, or cron to edit.");
        }
        if (input.runAt && input.cron) {
          throw new Error("Provide at most one of runAt or cron.");
        }

        const schedule =
          input.cron || input.runAt
            ? parseSchedule(input, this.now(), current)
            : {
                nextRunAt: current.nextRunAt,
                ...(current.cron ? { cron: current.cron } : {}),
                ...(current.timezone ? { timezone: current.timezone } : {}),
              };
        const reminder: Reminder = {
          id: current.id,
          requesterUserId: current.requesterUserId,
          channelId: current.channelId,
          createdAt: current.createdAt,
          content: content ?? current.content,
          ...(current.skipIfImagePosted
            ? { skipIfImagePosted: { ...current.skipIfImagePosted } }
            : {}),
          ...schedule,
        };
        const reminders = [...this.reminders];
        reminders[index] = reminder;
        await this.write(reminders);
        this.reminders = reminders;
        this.failedAttempts.delete(reminder.id);
        return { ...reminder };
      }),
    );
  }

  async cancel(channelId: string, reminderId: string) {
    await this.start();
    return this.forReminder(reminderId, () =>
      this.runExclusive(async () => {
        const index = this.reminders.findIndex(
          (reminder) =>
            reminder.id === reminderId && reminder.channelId === channelId,
        );
        if (index < 0) return false;
        const reminders = this.reminders.filter(
          (_, position) => position !== index,
        );
        await this.write(reminders);
        this.reminders = reminders;
        this.failedAttempts.delete(reminderId);
        return true;
      }),
    );
  }

  async tick() {
    await this.start();
    const now = this.now();
    const isDue = (reminder: Reminder) => {
      const failedAt = this.failedAttempts.get(reminder.id);
      return (
        Date.parse(reminder.nextRunAt) <= now.getTime() &&
        (!failedAt || now.getTime() - failedAt >= FAILED_ATTEMPT_BACKOFF_MS)
      );
    };

    for (const reminder of this.reminders.filter(isDue)) {
      await this.forReminder(reminder.id, async () => {
        // Edits and cancellations for this ID wait for delivery. Other IDs
        // only share the file write queue, never the Discord request.
        if (!this.reminders.includes(reminder) || !isDue(reminder)) return;
        let nextRunAt: string | undefined;
        try {
          if (reminder.cron)
            nextRunAt = cronNextRun(
              reminder.cron,
              reminder.timezone ?? LEGACY_DEFAULT_TIMEZONE,
              now,
            ).toISOString();
          await this.options.post(reminder);
        } catch (error) {
          this.failedAttempts.set(reminder.id, this.now().getTime());
          console.error("Reminder delivery failed", reminder.id, error);
          return;
        }
        await this.runExclusive(async () => {
          this.failedAttempts.delete(reminder.id);
          if (nextRunAt) reminder.nextRunAt = nextRunAt;
          else this.reminders.splice(this.reminders.indexOf(reminder), 1);
          // Checkpoint each successful delivery before posting the next.
          await this.write();
        });
      });
    }
  }

  private async load() {
    try {
      this.reminders = parseState(
        JSON.parse(await readFile(this.options.stateFile, "utf8")),
      ).reminders;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.reminders = [];
    }
  }

  private scheduleNextTick(generation: number) {
    if (generation !== this.generation) return;
    this.timer = this.schedule(() => {
      if (generation !== this.generation) return;
      this.timer = undefined;
      return this.tick()
        .catch((error) => console.error("Reminder tick failed", error))
        .finally(() => this.scheduleNextTick(generation));
    }, CHECK_INTERVAL_MS);
  }

  private async forReminder<T>(id: string, task: () => Promise<T>) {
    const previous = this.pending.get(id) ?? Promise.resolve();
    const current = previous.then(task, task);
    this.pending.set(id, current);
    try {
      return await current;
    } finally {
      if (this.pending.get(id) === current) this.pending.delete(id);
    }
  }

  private runExclusive<T>(task: () => Promise<T>) {
    const result = this.operation.then(task, task);
    this.operation = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async write(reminders = this.reminders) {
    const state: ReminderState = {
      version: 1,
      reminders,
    };
    await writeJsonFile(this.options.stateFile, state);
  }
}

let chatbotReminderScheduler: ReminderScheduler | undefined;

export function configureChatbotReminderScheduler(
  post: (reminder: Reminder) => Promise<void>,
) {
  chatbotReminderScheduler = new ReminderScheduler({
    stateFile:
      process.env.MINISAGO_REMINDER_STATE_FILE?.trim() || DEFAULT_STATE_FILE,
    post,
  });
  void chatbotReminderScheduler.start().catch((error) => {
    console.error("Failed to start reminder scheduler:", error);
  });
  return chatbotReminderScheduler;
}

export function getChatbotReminderScheduler() {
  return chatbotReminderScheduler;
}
