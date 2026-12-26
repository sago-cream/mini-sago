import { listGuildChannels } from "./api/guild-channels";
import { Cron } from "croner";
import { z } from "zod";
import {
  formatManagedServices,
  getServiceSubscriptionStore,
  MANAGED_SERVICE_DEFINITIONS,
  type ManagedServiceId,
  type ServiceSubscriptionStore,
} from "./service-subscriptions";

const service = z.enum(
  Object.keys(MANAGED_SERVICE_DEFINITIONS) as ManagedServiceId[],
);
const sections = z.enum(["subscriptions", "config", "status", "history"]);
export const readServiceSchema = {
  service: service.optional(),
  include: z.array(sections).min(1).max(4).optional(),
};
export const writeServiceSchema = {
  service,
  acknowledgeCrossServerVisibility: z.boolean().optional(),
  action: z.enum([
    "subscribe",
    "unsubscribe",
    "enable",
    "disable",
    "update_config",
    "run_now",
  ]),
  userId: z
    .string()
    .regex(/^\d{17,20}$/u)
    .optional(),
  channelId: z
    .string()
    .regex(/^\d{17,20}$/u)
    .optional(),
  config: z
    .strictObject({
      dailyTime: z.string().optional(),
      checkTimes: z.array(z.string()).optional(),
      checkIntervalMs: z.number().optional(),
    })
    .optional(),
};
type ReadInput = z.infer<z.ZodObject<typeof readServiceSchema>>;
type WriteInput = z.infer<z.ZodObject<typeof writeServiceSchema>>;
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const forum = z.strictObject({
  checkTimes: z
    .array(time)
    .min(1)
    .max(24)
    .refine((times) => new Set(times).size === times.length),
});
const vocab = z.strictObject({ dailyTime: time });
const feed = z.strictObject({
  checkIntervalMs: z.number().int().min(10000).max(86400000),
});
const schemas = {
  fx_lab: z.strictObject({}),
  codex_resets: feed,
  gamer_forum: forum,
  toefl_vocab: vocab,
  x_posts_primary: feed,
  x_posts_thsottiaux: feed,
  x_posts_hololive_dreams: feed,
};
// Never pass a job's deployment config (tokens, URLs, state paths) to the agent.
const publicConfig = z.object({
  source: z.string().optional(),
  handle: z.string().optional(),
  onlyAuthoredPosts: z.boolean().optional(),
  timezone: z.string().optional(),
  checkTimes: z.array(z.string()).optional(),
  dailyTime: z.string().optional(),
  checkIntervalMs: z.number().optional(),
  digestSchedule: z
    .object({ time: z.string(), timezone: z.string() })
    .nullable()
    .optional(),
});
type Check = {
  startedAt: string;
  finishedAt: string;
  trigger: "manual" | "scheduled";
  outcome: "ok" | "failed";
  error?: string;
};
type Job = {
  config: Record<string, unknown>;
  next: () => string | null;
  stop: () => void;
  running: boolean;
  history: Check[];
  run: (manual: boolean) => Promise<Check | undefined>;
  schedule: () => void;
};

export class ServiceInputError extends Error {}
export class ManagedServices {
  private jobs = new Map<ManagedServiceId, Job>();
  constructor(private store: ServiceSubscriptionStore) {}
  private enabled(id: ManagedServiceId) {
    return this.store.list().controls?.[id]?.enabled ?? true;
  }

  register(
    id: ManagedServiceId,
    defaults: Record<string, unknown>,
    check: (config: Record<string, unknown>, manual: boolean) => Promise<void>,
  ) {
    const safeDefaults = publicConfig.parse(defaults);
    const refresh = () => {
      const saved = this.store.list().controls?.[id]?.config;
      return { ...safeDefaults, ...(saved ? schemas[id].parse(saved) : {}) };
    };
    const job: Job = {
      config: refresh(),
      next: () => null,
      stop: () => {},
      running: false,
      history: [],
      run: async (manual) => {
        if (job.running || !this.enabled(id)) return;
        job.running = true;
        const startedAt = new Date().toISOString();
        let failure: string | undefined;
        try {
          await check(job.config, manual);
        } catch (error) {
          failure =
            error instanceof AggregateError
              ? "Delivery failed"
              : error instanceof SyntaxError
                ? "Invalid data"
                : "Check failed";
          console.error(`Managed service ${id} failed: ${failure}`);
        } finally {
          job.running = false;
        }
        const entry: Check = {
          startedAt,
          finishedAt: new Date().toISOString(),
          trigger: manual ? "manual" : "scheduled",
          outcome: failure ? "failed" : "ok",
          ...(failure ? { error: failure } : {}),
        };
        job.history.unshift(entry);
        job.history.length = Math.min(20, job.history.length);
        return entry;
      },
      schedule: () => {
        job.stop();
        job.config = refresh();
        job.next = () => null;
        if (!this.enabled(id)) return;
        const tick = () => void job.run(false);
        if (id === "gamer_forum") {
          const timers = (job.config.checkTimes as string[]).map((time) => {
            const [hour, minute] = time.split(":").map(Number);
            return new Cron(
              `${minute} ${hour} * * *`,
              { timezone: String(job.config.timezone) },
              tick,
            );
          });
          job.next = () =>
            timers.flatMap((t) => t.nextRun()?.toISOString() ?? []).sort()[0] ??
            null;
          job.stop = () => timers.forEach((t) => t.stop());
        } else {
          const interval = Number(job.config.checkIntervalMs);
          const delay = job.config.digestSchedule
            ? Math.min(interval, 60000)
            : interval;
          let next = Date.now() + delay;
          const timer = setInterval(() => {
            next = Date.now() + delay;
            tick();
          }, delay);
          job.next = () => new Date(next).toISOString();
          job.stop = () => clearInterval(timer);
        }
      },
    };
    this.jobs.get(id)?.stop();
    this.jobs.set(id, job);
    job.schedule();
    void job.run(false);
    return () => job.stop();
  }

  handlers(
    resolveGuild: (channelId: string) => Promise<string>,
    request?: import("./api/request").DiscordRequest,
    identity?: { requesterUserId: string; botUserId: string },
  ) {
    return {
      listChannels: async (input: Parameters<typeof listGuildChannels>[2]) => {
        if (!request || !identity)
          throw new ServiceInputError("無法確認頻道權限。");
        return listGuildChannels(request, identity, input);
      },
      read: ({ service, include = ["subscriptions"] }: ReadInput) => {
        const listing = formatManagedServices(this.store.list());
        return {
          services: listing.services
            .filter((s) => !service || s.id === service)
            .map(({ id, name, destinations }) => {
              const job = this.jobs.get(id);
              const last = job?.history[0];
              return {
                id,
                name,
                ...(include.includes("subscriptions") ? { destinations } : {}),
                ...(include.includes("config")
                  ? {
                      config: job ? structuredClone(job.config) : null,
                      writable: Object.keys(schemas[id].shape),
                    }
                  : {}),
                ...(include.includes("status")
                  ? {
                      status: {
                        enabled: this.enabled(id),
                        health: !job
                          ? "unavailable"
                          : !this.enabled(id)
                            ? "disabled"
                            : job.running
                              ? "running"
                              : (last?.outcome ?? "idle"),
                        lastRunAt: last?.finishedAt ?? null,
                        nextRunAt: job?.next() ?? null,
                      },
                    }
                  : {}),
                ...(include.includes("history")
                  ? { history: job?.history.slice() ?? [] }
                  : {}),
              };
            }),
        };
      },
      configure: async ({
        service,
        action,
        channelId,
        userId,
        config,
        acknowledgeCrossServerVisibility,
      }: WriteInput) => {
        const subscription = action === "subscribe" || action === "unsubscribe";
        if (
          subscription !== !!channelId ||
          (action === "update_config") !== (config !== undefined)
        )
          throw new ServiceInputError(
            "Supply channelId only for subscriptions and config only for update_config.",
          );
        if (
          (subscription && service === "codex_resets") !==
          (userId !== undefined)
        )
          throw new ServiceInputError(
            "Supply userId only and always for Codex Resets subscriptions.",
          );
        if (action === "subscribe") {
          const guildId = await resolveGuild(channelId!);
          if (service === "fx_lab") {
            if (!request || !identity)
              throw new ServiceInputError("Discord verification required.");
            const { prepareFxLabSubscription } =
              await import("./fx-lab/channel");
            await prepareFxLabSubscription(
              request,
              { guildId, channelId: channelId! },
              this.store.destinations(service),
              acknowledgeCrossServerVisibility,
            );
            // Subscribing is silent. Check delivery permissions without a probe post.
            const lookup = await listGuildChannels(
              request,
              identity,
              {
                guild: guildId,
                channel: channelId!,
              },
              "recheck",
            );
            const room =
              lookup.status === "complete"
                ? lookup.channels.find((c) => c.channelId === channelId)
                : undefined;
            if (
              !room?.canSend ||
              !room.canManageWebhooks ||
              room.kind !== "text"
            )
              throw new ServiceInputError(
                "請確認你和 MiniSago 都能查看該公開文字頻道，且 MiniSago 能發送訊息與管理 Webhook。",
              );
          }
          await this.store.configure({
            service,
            action,
            channelId: channelId!,
            userId,
            guildId,
          });
        } else if (action === "unsubscribe") {
          await this.store.configure({
            service,
            action,
            channelId: channelId!,
            userId,
          });
        } else {
          const job = this.jobs.get(service);
          if (!job)
            throw new ServiceInputError(
              "Service unavailable in this deployment.",
            );
          if (action === "run_now") {
            const result = await job.run(true);
            if (!result)
              throw new ServiceInputError(
                "Service disabled or already running.",
              );
            return { service, action, outcome: result.outcome };
          }
          if (action === "update_config") {
            const parsed = schemas[service].safeParse(config);
            if (!parsed.success)
              throw new ServiceInputError(
                `Invalid ${service} config. Expected ${Object.keys(schemas[service].shape).join(", ")}.`,
              );
            await this.store.setControl(service, { config: parsed.data });
          } else
            await this.store.setControl(service, {
              enabled: action === "enable",
            });
          job.schedule();
        }
        return { service, action };
      },
    };
  }
}
let shared: ManagedServices | undefined;
export function managedServices() {
  return (shared ??= new ManagedServices(getServiceSubscriptionStore()));
}
