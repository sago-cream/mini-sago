import { dirname, join } from "node:path";
import { z } from "zod";
import { createDiscordRequest, type DiscordRequest } from "../api/request";
import { managedServices } from "../managed-services";
import {
  getServiceSubscriptionStore,
  type ServiceSubscriptionStore,
} from "../service-subscriptions";
import { readJsonFile, writeJsonFile } from "./job-utils";

const endpoint = "https://codex-resets.com/api/v1/status";
const reset = z.object({ id: z.string().min(1), reset_type: z.string() });
const status = z.object({
  latest_reset: reset.nullable(),
  scheduled_reset: reset
    .extend({ scheduled_for: z.iso.datetime({ offset: true }).nullable() })
    .nullable(),
  active_watch: z
    .object({
      observed_at: z.iso.datetime({ offset: true }),
      expires_at: z.iso.datetime({ offset: true }),
      reset_type: z.string().nullish(),
    })
    .nullable(),
});

export function resetAlerts(data: unknown, now = Date.now()) {
  const {
    latest_reset: latest,
    scheduled_reset: scheduled,
    active_watch: watch,
  } = status.parse(data);
  const alerts: { key: string; message: string; completed?: boolean }[] = [];
  if (latest?.reset_type === "regular")
    alerts.push({
      key: `latest:${latest.id}`,
      message: "Codex 一般額度已重置。",
      completed: true,
    });
  if (scheduled?.reset_type === "regular") {
    const time = scheduled.scheduled_for
      ? `，預定於 <t:${Math.floor(Date.parse(scheduled.scheduled_for) / 1000)}:F> 執行`
      : "";
    alerts.push({
      key: `scheduled:${scheduled.id}`,
      message: `Codex 已預告一般額度重置${time}，尚未確認執行。`,
    });
  }
  if (
    watch &&
    Date.parse(watch.expires_at) > now &&
    (watch.reset_type == null || watch.reset_type === "regular")
  )
    alerts.push({
      key: `watch:${watch.observed_at}`,
      message: "Codex Resets 偵測到可能重置的訊號，尚未確認。",
    });
  return alerts;
}

class ResetBatchSkipped extends Error {}

export async function deliverResetAlerts(
  data: unknown,
  store: ServiceSubscriptionStore,
  stateFile: string,
  request: DiscordRequest,
) {
  const alerts = resetAlerts(data);
  if (!store.enabled("codex_resets")) return;
  let revision = store.revision;
  const destinations = store.destinations("codex_resets");
  let current: Set<string> | undefined;
  const state = await readJsonFile<Record<string, string[]>>(
    stateFile,
    () => ({}),
  );
  const rooms = new Map<string, Set<string>>();
  let changed = false;
  for (const { guildId, channelId, userId } of destinations) {
    if (!userId) continue;
    const room = `${guildId}:${channelId}`;
    const users = rooms.get(room) ?? new Set<string>();
    users.add(userId);
    rooms.set(room, users);
    const key = `${room}:${userId}`;
    // The latest completed reset may be historical when a user first subscribes.
    if (!state[key]) {
      state[key] = alerts.filter((a) => a.completed).map((a) => a.key);
      changed = true;
    }
  }
  if (changed) await writeJsonFile(stateFile, state);
  const failures: unknown[] = [];
  for (const [room, users] of rooms) {
    if (!store.enabled("codex_resets")) break;
    const [guildId, channelId] = room.split(":");
    const eligible = (ids: string[]) => {
      if (revision !== store.revision) {
        current = new Set(
          store
            .destinations("codex_resets")
            .map((d) => `${d.guildId}:${d.channelId}:${d.userId}`),
        );
        revision = store.revision;
      }
      return ids.filter((id) => !current || current.has(`${room}:${id}`));
    };
    try {
      let verified = false;
      for (const alert of alerts) {
        const pending = [...users].filter(
          (id) => !state[`${room}:${id}`].includes(alert.key),
        );
        if (!pending.length) continue;
        if (!verified) {
          const channel = await request<{ guild_id?: string }>(
            `/channels/${channelId}`,
          );
          if (channel.guild_id !== guildId)
            throw new Error("Codex Resets destination guild mismatch");
          verified = true;
        }
        for (let i = 0; i < pending.length; i += 75) {
          if (!store.enabled("codex_resets")) break;
          const original = eligible(pending.slice(i, i + 75));
          if (!original.length) continue;
          let batch = original;
          const body = () => ({
            content: `${batch.map((id) => `<@${id}>`).join(" ")} ${alert.message} <https://codex-resets.com/>`,
            allowed_mentions: { parse: [], users: batch },
          });
          try {
            await request(`/channels/${channelId}/messages`, {
              method: "POST",
              body: body(),
              retryJsonBody: () => {
                if (!store.enabled("codex_resets"))
                  throw new ResetBatchSkipped();
                // A removed recipient may rejoin during a later backoff.
                batch = eligible(original);
                if (!batch.length) throw new ResetBatchSkipped();
                return body();
              },
            });
          } catch (error) {
            if (error instanceof ResetBatchSkipped) continue;
            throw error;
          }
          for (const id of batch) {
            const key = `${room}:${id}`;
            state[key] = [...state[key], alert.key].slice(-100);
          }
          await writeJsonFile(stateFile, state);
        }
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures);
}

export function startCodexResetMonitor() {
  const token = process.env.DISCORD_BOT_TOKEN?.trim();
  if (!token || process.env.CODEX_RESETS_DISABLED === "true") return;
  const stateFile =
    process.env.CODEX_RESETS_STATE_FILE?.trim() ||
    join(
      dirname(
        process.env.MINISAGO_SERVICE_SUBSCRIPTIONS_FILE?.trim() ||
          ".data/service-subscriptions.json",
      ),
      "codex-resets.json",
    );
  const store = getServiceSubscriptionStore();
  const request = createDiscordRequest(token);
  return managedServices().register(
    "codex_resets",
    { source: "Codex Resets", checkIntervalMs: 60000 },
    async () => {
      if (!store.destinations("codex_resets").length) return;
      const response = await fetch(endpoint, {
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error(`Codex Resets HTTP ${response.status}`);
      const { data } = (await response.json()) as { data: unknown };
      await deliverResetAlerts(data, store, stateFile, request);
    },
  );
}
