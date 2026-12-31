import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseEnv } from "node:util";
import { AuthRequired, CcxpSource, InteractiveLoginRequired } from "./source";
import { syncMeetings } from "./sync";

import {
  CcxpSyncQueue,
  type CcxpCollectorStatus,
} from "../../contracts/ccxp-sync";

// Taiwan has no daylight-saving transitions: 03:00 Asia/Taipei is 19:00 UTC.
export function nextNightly(now: number) {
  const next = new Date(now);
  next.setUTCHours(19, 0, 0, 0);
  if (next.getTime() <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime();
}

function nextSync(now: number, pending: number) {
  return Math.min(nextNightly(now), pending ? now + 15 * 60000 : Infinity);
}

async function readJson(path: string) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}
async function saveJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true, mode: 0o750 });
  await writeFile(`${path}.tmp`, JSON.stringify(value), { mode: 0o640 });
  await rename(`${path}.tmp`, path);
}

class AttemptTimeout extends Error {}

async function bounded<T>(operation: () => Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AttemptTimeout()), ms);
    });
    return await Promise.race([operation(), expired]);
  } finally {
    clearTimeout(timer);
  }
}

function networkTimeout(error: unknown) {
  if (!(error instanceof Error)) return false;
  return (
    ("code" in error && error.code === "ETIMEDOUT") ||
    /\b(?:net::ERR_(?:CONNECTION_)?TIMED_OUT|ETIMEDOUT)\b|^page\.goto: Timeout \d+ms exceeded/.test(
      error.message,
    )
  );
}

type Source = Pick<CcxpSource, "list" | "download" | "close">;
export async function collectOnce(
  options: {
    indexPath?: string;
    stateDir?: string;
    credentialsPath?: string;
    extensionPath?: string;
    queuePath?: string;
    now?: () => number;
    openMs?: number;
    syncMs?: number;
    cleanupMs?: number;
    recycle?: () => void;
    openSource?: (
      input: Parameters<typeof CcxpSource.open>[0],
    ) => Promise<Source>;
    sync?: typeof syncMeetings;
  } = {},
) {
  const indexPath =
    options.indexPath ??
    process.env.CCXP_INDEX_PATH ??
    "/index/meetings.sqlite";
  const stateDir = options.stateDir ?? process.env.CCXP_STATE_DIR ?? "/state";
  const credentialsPath =
    options.credentialsPath ??
    process.env.CCXP_CREDENTIALS_FILE ??
    "/run/secrets/ccxp.env";
  const extensionPath = resolve(
    options.extensionPath ?? process.env.CCXP_EXTENSION_PATH ?? "/opt/ccxplite",
  );
  const now = options.now ?? Date.now;
  // A separate SQLite lock leaves the manual request queue writable. The OS
  // releases it on exit, including a watchdog restart or container crash.
  await mkdir(dirname(indexPath), { recursive: true, mode: 0o750 });
  const lock = new Database(indexPath + ".lock", { create: true });
  let recycle = false;
  let queue: CcxpSyncQueue | undefined;
  try {
    try {
      lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "SQLITE_BUSY"
      )
        return;
      throw error;
    }
    queue = new CcxpSyncQueue(
      options.queuePath ??
        process.env.CCXP_SYNC_QUEUE_PATH ??
        "/control/requests.sqlite",
    );
    const statusPath = `${indexPath}.status.json`;
    const previous = (await readJson(statusPath)) as
      | CcxpCollectorStatus
      | undefined;
    const control = (await readJson(`${stateDir}/control.json`)) as
      | { fingerprint?: string; nextRunAt?: number; scheduleVersion?: number }
      | undefined;
    const attempt = new AbortController();
    let cleanup: (() => Promise<void>) | undefined;
    let fingerprint = "missing";
    let health: CcxpCollectorStatus;
    let nextRunAt = nextSync(now(), previous?.coverage?.pending ?? 0);
    const request = queue.active();
    try {
      const text = await readFile(credentialsPath, "utf8").catch(() => "");
      fingerprint = createHash("sha256").update(text).digest("hex");
      const unchanged = control?.fingerprint === fingerprint;
      if (
        unchanged &&
        (previous?.state === "auth_required" ||
          (previous?.reason === "interactive_login_required" &&
            control?.nextRunAt === Number.MAX_SAFE_INTEGER)) &&
        !previous.running
      ) {
        if (request) queue.finish(request.id, "auth_required", now());
        return;
      }
      if (
        unchanged &&
        control?.scheduleVersion === 1 &&
        (control.nextRunAt ?? 0) > now() &&
        !request &&
        !previous?.running &&
        process.env.CCXP_FORCE_SYNC !== "true"
      )
        return;
      if (request) queue.start(request.id, now());
      await saveJson(statusPath, {
        ...previous,
        state: previous?.state ?? "unavailable",
        episode: previous?.episode ?? randomUUID(),
        updatedAt: previous?.updatedAt ?? new Date(now()).toISOString(),
        running: true,
        nextRunAt: new Date(nextRunAt).toISOString(),
      });
      // A restart must not turn a completed nightly run into another startup run.
      await saveJson(`${stateDir}/control.json`, {
        fingerprint,
        nextRunAt,
        scheduleVersion: 1,
      });
      const env = parseEnv(text);
      if (!env.CCXP_ACCOUNT?.trim() || !env.CCXP_PASSWORD)
        throw new AuthRequired();
      const credentials = {
        account: env.CCXP_ACCOUNT.trim(),
        password: env.CCXP_PASSWORD,
      };
      const source = await bounded(
        () =>
          (options.openSource ?? CcxpSource.open)({
            ownCleanup: (close) => {
              cleanup = close;
            },
            stateDir,
            extensionPath,
            credentials,
          }),
        options.openMs ?? 120000,
      );
      cleanup = () => source.close();
      const coverage = await bounded(
        () =>
          (options.sync ?? syncMeetings)(source, indexPath, {
            delayMs: 500,
            signal: attempt.signal,
          }),
        options.syncMs ?? 15 * 60000,
      );
      health = {
        state: "healthy",
        coverage,
        updatedAt: new Date(now()).toISOString(),
        episode: randomUUID(),
      };
      nextRunAt = nextSync(now(), coverage.pending);
      console.log(JSON.stringify({ event: "ccxp_sync", ...coverage }));
    } catch (error) {
      const auth = error instanceof AuthRequired;
      const interactive = error instanceof InteractiveLoginRequired;
      const hung = error instanceof AttemptTimeout;
      const network = networkTimeout(error);
      if (hung) {
        attempt.abort();
        recycle = true;
      }
      if (hung || network) nextRunAt = nextSync(now(), 1);
      health = {
        state: auth ? "auth_required" : "unavailable",
        coverage: previous?.coverage,
        updatedAt: new Date(now()).toISOString(),
        episode:
          auth && previous?.state === "auth_required"
            ? previous.episode
            : randomUUID(),
        reason: interactive
          ? "interactive_login_required"
          : auth
            ? error.reason
            : hung
              ? "attempt_timeout"
              : network
                ? "network_timeout"
                : "sync_failed",
      };
      // An unchanged rejected password is never submitted again. Rotation is detected on the next poll.
      if (auth || interactive) nextRunAt = Number.MAX_SAFE_INTEGER;
      console.log(
        JSON.stringify({
          event: "ccxp_sync",
          state: health.state,
          reason: health.reason,
        }),
      );
    } finally {
      if (cleanup) {
        try {
          await bounded(cleanup, options.cleanupMs ?? 10000);
        } catch {
          recycle = true;
          console.warn("CCXP browser cleanup failed; recycling collector.");
        }
      }
    }
    await saveJson(statusPath, {
      ...health,
      running: false,
      nextRunAt:
        health.state === "auth_required" ||
        health.reason === "interactive_login_required"
          ? null
          : new Date(nextRunAt).toISOString(),
    });
    await saveJson(`${stateDir}/control.json`, {
      fingerprint,
      nextRunAt,
      scheduleVersion: 1,
    });
    if (request)
      queue.finish(
        request.id,
        health.state === "healthy"
          ? "completed"
          : health.state === "auth_required" ||
              health.reason === "interactive_login_required"
            ? "auth_required"
            : "failed",
        now(),
      );
  } finally {
    // A timeout does not cancel Playwright or an in-flight index write.
    // Never start another poll in this process. Compose restarts the whole
    // container, including any abandoned Chromium children.
    if (recycle) (options.recycle ?? (() => process.exit(1)))();
    queue?.close();
    lock.close();
  }
}

if (import.meta.main) {
  do {
    try {
      await collectOnce();
    } catch {
      console.error("CCXP collector could not persist its state.");
    }
    if (process.argv.includes("--once")) break;
    await Bun.sleep(60000);
  } while (true);
}
