import { CcxpSyncQueue } from "../../contracts/ccxp-sync";
import { test, expect } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectOnce } from "./main";
import { AuthRequired, InteractiveLoginRequired } from "./source";

test("rejected credentials pause login across restarts; file rotation resumes and clears health", async () => {
  const root = await mkdtemp(join(tmpdir(), "ccxp-rotation-"));
  try {
    const indexPath = join(root, "index.sqlite");
    const credentialsPath = join(root, "ccxp.env");
    await writeFile(
      credentialsPath,
      "CCXP_ACCOUNT=test\nCCXP_PASSWORD=old-password\n",
    );
    let opens = 0,
      closes = 0;
    const options = {
      indexPath,
      queuePath: join(root, "control/requests.sqlite"),
      credentialsPath,
      stateDir: join(root, "state"),
      openSource: async (input: { credentials: { password: string } }) => {
        opens++;
        if (input.credentials.password !== "new-password")
          throw new AuthRequired("password_expired");
        return {
          list: async () => [],
          download: async () => ({ bytes: new Uint8Array(), contentType: "" }),
          close: async () => {
            closes++;
          },
        };
      },
      sync: async () => ({
        checkedAt: new Date().toISOString(),
        listed: 1,
        indexed: 1,
        pending: 0,
        empty: 0,
        unsupported: 0,
      }),
    };
    await collectOnce(options);
    const blocked = await Bun.file(`${indexPath}.status.json`).json();
    expect(blocked).toMatchObject({
      state: "auth_required",
      reason: "password_expired",
    });
    await collectOnce(options);
    expect(opens).toBe(1);
    await writeFile(
      credentialsPath,
      "CCXP_ACCOUNT=test\nCCXP_PASSWORD=another-old-password\n",
    );
    await collectOnce(options);
    expect(opens).toBe(2);
    expect((await Bun.file(`${indexPath}.status.json`).json()).episode).toBe(
      blocked.episode,
    );
    await writeFile(
      credentialsPath,
      "CCXP_ACCOUNT=test\nCCXP_PASSWORD=new-password\n",
    );
    await collectOnce(options);
    expect(opens).toBe(3);
    expect(closes).toBe(1);
    expect((await Bun.file(`${indexPath}.status.json`).json()).state).toBe(
      "healthy",
    );
    await collectOnce(options);
    expect(opens).toBe(3);
    expect(await Bun.file(`${indexPath}.status.json`).text()).not.toContain(
      "password=",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("nightly schedule survives polls/restarts and downtime; manual sync runs early and recovers interrupted requests", async () => {
  const root = await mkdtemp(join(tmpdir(), "ccxp-nightly-"));
  const queuePath = join(root, "control/requests.sqlite");
  const queue = new CcxpSyncQueue(queuePath);
  try {
    let time = Date.parse("2026-09-24T10:00:00Z");
    const indexPath = join(root, "index.sqlite");
    const credentialsPath = join(root, "ccxp.env");
    await writeFile(credentialsPath, "CCXP_ACCOUNT=test\nCCXP_PASSWORD=test\n");
    let syncs = 0,
      fail = false;
    const options = {
      indexPath,
      credentialsPath,
      queuePath,
      stateDir: join(root, "state"),
      now: () => time,
      openSource: async () => ({
        list: async () => [],
        download: async () => ({ bytes: new Uint8Array(), contentType: "" }),
        close: async () => {},
      }),
      sync: async () => {
        syncs++;
        if (fail) throw new Error("unavailable");
        return {
          checkedAt: new Date(time).toISOString(),
          listed: 3,
          indexed: 1,
          pending: 0,
          empty: 0,
          unsupported: 0,
        };
      },
    };
    await collectOnce(options);
    expect(syncs).toBe(1);
    const status = () => Bun.file(`${indexPath}.status.json`).json();
    expect((await status()).nextRunAt).toBe("2026-09-24T19:00:00.000Z");
    time += 16 * 60000;
    await collectOnce(options);
    expect(syncs).toBe(1); // With no backlog, polling does not trigger an extra run.
    time = Date.parse("2026-09-24T18:59:59Z");
    await collectOnce(options);
    expect(syncs).toBe(1);
    time += 1000;
    await collectOnce(options);
    expect(syncs).toBe(2);
    expect((await status()).nextRunAt).toBe("2026-09-25T19:00:00.000Z");
    time += 1000;
    queue.enqueue("manual", time);
    queue.start("manual", time); // The collector died with this request in progress.
    await collectOnce(options);
    expect(syncs).toBe(3);
    expect(queue.latest()?.state).toBe("completed");
    expect((await status()).coverage.pending).toBe(0);
    await collectOnce(options);
    expect(syncs).toBe(3);
    time = Date.parse("2026-09-28T12:00:00Z");
    fail = true;
    queue.enqueue("failure", time);
    await collectOnce(options);
    expect(syncs).toBe(4);
    expect(queue.latest()?.state).toBe("failed");
    expect((await status()).nextRunAt).toBe("2026-09-28T19:00:00.000Z");
    expect((await status()).running).toBe(false);
  } finally {
    queue.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("manual requests cannot resubmit rejected credentials, even with the diagnostic override", async () => {
  const root = await mkdtemp(join(tmpdir(), "ccxp-blocked-"));
  const queuePath = join(root, "requests.sqlite");
  const queue = new CcxpSyncQueue(queuePath);
  const previousForce = process.env.CCXP_FORCE_SYNC;
  try {
    const credentialsPath = join(root, "ccxp.env");
    await writeFile(
      credentialsPath,
      "CCXP_ACCOUNT=test\nCCXP_PASSWORD=rejected\n",
    );
    let attempts = 0;
    const options = {
      queuePath,
      credentialsPath,
      indexPath: join(root, "index.sqlite"),
      stateDir: join(root, "state"),
      openSource: async () => {
        attempts++;
        throw new AuthRequired();
      },
    };
    await collectOnce(options);
    queue.enqueue("manual");
    process.env.CCXP_FORCE_SYNC = "true";
    await collectOnce(options);
    expect(attempts).toBe(1);
    expect(queue.latest()?.state).toBe("auth_required");
  } finally {
    if (previousForce === undefined) delete process.env.CCXP_FORCE_SYNC;
    else process.env.CCXP_FORCE_SYNC = previousForce;
    queue.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("pending work continues in 15-minute batches and settles to nightly when the archive is ready", async () => {
  const root = await mkdtemp(join(tmpdir(), "ccxp-backfill-"));
  try {
    let time = Date.parse("2026-09-24T10:00:00Z"),
      pending = 100,
      syncs = 0;
    const indexPath = join(root, "index.sqlite"),
      credentialsPath = join(root, "ccxp.env");
    await writeFile(credentialsPath, "CCXP_ACCOUNT=test\nCCXP_PASSWORD=test\n");
    const options = {
      indexPath,
      credentialsPath,
      queuePath: join(root, "requests.sqlite"),
      stateDir: join(root, "state"),
      now: () => time,
      openSource: async () => ({
        list: async () => [],
        download: async () => ({ bytes: new Uint8Array(), contentType: "" }),
        close: async () => {},
      }),
      sync: async () => {
        syncs++;
        return {
          checkedAt: new Date(time).toISOString(),
          listed: 200,
          indexed: 200 - pending,
          pending,
          empty: 0,
          unsupported: 0,
        };
      },
    };
    const status = () => Bun.file(`${indexPath}.status.json`).json();
    await collectOnce(options);
    expect((await status()).nextRunAt).toBe("2026-09-24T10:15:00.000Z");
    time += 14 * 60000;
    await collectOnce(options);
    expect(syncs).toBe(1);
    time += 60000;
    pending = 0;
    await collectOnce(options);
    expect(syncs).toBe(2);
    expect((await status()).nextRunAt).toBe("2026-09-24T19:00:00.000Z");
    time += 15 * 60000;
    await collectOnce(options);
    expect(syncs).toBe(2);
    // A pending batch near the nightly boundary must not postpone that run.
    time = Date.parse("2026-09-24T18:55:00Z");
    pending = 1;
    const queue = new CcxpSyncQueue(options.queuePath);
    queue.enqueue("manual", time);
    queue.close();
    await collectOnce(options);
    expect((await status()).nextRunAt).toBe("2026-09-24T19:00:00.000Z");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("network outage and stuck cleanup clear running, redact secrets and retry once due", async () => {
  const root = await mkdtemp(join(tmpdir(), "ccxp-timeout-"));
  const credentialsPath = join(root, "credentials"),
    indexPath = join(root, "index"),
    queuePath = join(root, "queue");
  const q = new CcxpSyncQueue(queuePath);
  try {
    await writeFile(
      credentialsPath,
      "CCXP_ACCOUNT=test\nCCXP_PASSWORD=fixture\n",
    );
    let time = Date.parse("2026-09-24T10:00Z"),
      opens = 0,
      recycles = 0;
    const status = () => Bun.file(indexPath + ".status.json").json();
    const options = {
      credentialsPath,
      indexPath,
      queuePath,
      stateDir: root,
      now: () => time,
      cleanupMs: 15,
      recycle: () => {
        recycles++;
      },
      openSource: async () => {
        opens++;
        return {
          list: async () => {
            throw Error(
              "page.goto: net::ERR_CONNECTION_TIMED_OUT at https://example.invalid/?ACIXSTORE=private",
            );
          },
          download: async () => ({ bytes: new Uint8Array(), contentType: "" }),
          close: async () => new Promise<void>(() => {}),
        };
      },
    };
    q.enqueue("manual", time);
    await collectOnce(options);
    expect(await status()).toMatchObject({
      running: false,
      state: "unavailable",
      reason: "network_timeout",
      nextRunAt: "2026-09-24T10:15:00.000Z",
    });
    expect(JSON.stringify(await status())).not.toContain("private");
    expect(q.latest()?.state).toBe("failed");
    expect(recycles).toBe(1);
    await collectOnce(options);
    expect(opens).toBe(1);
    time += 900000;
    await collectOnce(options);
    expect(opens).toBe(2);
  } finally {
    q.close();
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["open", "sync", "auth"])(
  "collector bounds %s stalls, excludes other writers and preserves auth pause",
  async (stage) => {
    const root = await mkdtemp(join(tmpdir(), "ccxp-stall-"));
    try {
      const credentialsPath = join(root, "credentials"),
        indexPath = join(root, "index");
      await writeFile(
        credentialsPath,
        "CCXP_ACCOUNT=test\nCCXP_PASSWORD=fixture\n",
      );
      let opens = 0,
        closes = 0,
        recycles = 0;
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      const hang = () => new Promise<never>(() => {});
      const options = {
        indexPath,
        credentialsPath,
        queuePath: join(root, "queue"),
        stateDir: root,
        now: () => Date.parse("2026-09-24T10:00Z"),
        openMs: 100,
        syncMs: 100,
        cleanupMs: 100,
        recycle: () => {
          recycles++;
        },
        openSource: async ({
          ownCleanup,
        }: {
          ownCleanup?: (close: () => Promise<void>) => void;
        }) => {
          opens++;
          started();
          const close = async () => {
            closes++;
            if (stage === "auth") await hang();
          };
          ownCleanup?.(close);
          if (stage === "auth") throw new AuthRequired("password_expired");
          if (stage === "open") return hang();
          return { list: hang, download: hang, close };
        },
      };
      const attempt = collectOnce(options);
      await ready;
      await collectOnce(options);
      expect(opens).toBe(1);
      await attempt;
      expect(closes).toBe(1);
      expect(recycles).toBe(1);
      expect(await Bun.file(indexPath + ".status.json").json()).toMatchObject({
        running: false,
        state: stage === "auth" ? "auth_required" : "unavailable",
        reason: stage === "auth" ? "password_expired" : "attempt_timeout",
        nextRunAt: stage === "auth" ? null : "2026-09-24T10:15:00.000Z",
      });
      await collectOnce({
        ...options,
        now: () => Date.parse("2026-09-24T10:14Z"),
      });
      expect(opens).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("a listing that resumes during timeout cleanup cannot publish a late index", async () => {
  const root = await mkdtemp(join(tmpdir(), "ccxp-late-"));
  try {
    const credentialsPath = join(root, "credentials"),
      indexPath = join(root, "index");
    await writeFile(
      credentialsPath,
      "CCXP_ACCOUNT=test\nCCXP_PASSWORD=fixture\n",
    );
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    await collectOnce({
      credentialsPath,
      indexPath,
      stateDir: root,
      queuePath: join(root, "queue"),
      syncMs: 20,
      recycle: () => {},
      openSource: async () => ({
        list: async () => {
          calls++;
          await waiting;
          return [];
        },
        download: async () => {
          throw Error("unexpected download");
        },
        close: async () => {
          release();
          await Bun.sleep(40);
        },
      }),
    });
    expect(calls).toBe(1);
    expect(await Bun.file(indexPath).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("interactive login pauses retries and manual requests until local sign-in succeeds", async () => {
  const root = await mkdtemp(join(tmpdir(), "ccxp-interactive-"));
  const indexPath = join(root, "index");
  const credentialsPath = join(root, "credentials");
  const queuePath = join(root, "queue");
  const queue = new CcxpSyncQueue(queuePath);
  try {
    await writeFile(
      credentialsPath,
      "CCXP_ACCOUNT=test\nCCXP_PASSWORD=fixture\n",
    );
    let opens = 0;
    const options = {
      indexPath,
      credentialsPath,
      queuePath,
      stateDir: root,
      openSource: async () => {
        opens++;
        if (opens === 1) throw new InteractiveLoginRequired();
        return {
          list: async () => [],
          download: async () => ({ bytes: new Uint8Array(), contentType: "" }),
          close: async () => {},
        };
      },
      sync: async () => ({
        checkedAt: new Date().toISOString(),
        listed: 1,
        pending: 0,
        indexed: 1,
        empty: 0,
        unsupported: 0,
      }),
    };
    await collectOnce(options);
    const status = () => Bun.file(indexPath + ".status.json").json();
    expect(await status()).toMatchObject({
      state: "unavailable",
      reason: "interactive_login_required",
      running: false,
      nextRunAt: null,
    });
    queue.enqueue("manual");
    await collectOnce(options);
    expect(queue.latest()?.state).toBe("auth_required");
    expect(opens).toBe(1);
    const controlPath = join(root, "control.json");
    const control = await Bun.file(controlPath).json();
    await writeFile(controlPath, JSON.stringify({ ...control, nextRunAt: 0 }));
    await collectOnce(options);
    expect(opens).toBe(2);
    expect((await status()).state).toBe("healthy");
  } finally {
    queue.close();
    await rm(root, { recursive: true, force: true });
  }
});
