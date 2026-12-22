import { getServiceSubscriptionStore } from "../service-subscriptions";
import type { BrokerRecord, BrokerSnapshot } from "./broker-types";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fxDecisionSchema, type FxDecision } from "../../../contracts/fx-lab";
import { researchAccount, type FxJournal } from "./account";
import { validateFreshFixing, type FxFixing } from "./rates";

export function fxLabEnabled() {
  return (
    process.env.MINISAGO_FX_LAB_ENABLED === "true" &&
    getServiceSubscriptionStore().list().controls?.fx_lab?.enabled !== false
  );
}
export function fxLabPath(env = process.env) {
  return (
    env.MINISAGO_FX_LAB_PATH?.trim() ||
    (env.NODE_ENV === "production"
      ? "/app/state/fx-lab.sqlite"
      : ".data/fx-lab.sqlite")
  );
}

export class FxLabStore {
  private db: Database;
  constructor(path: string) {
    const fileBacked = path !== ":memory:";
    if (fileBacked) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const newFile = fileBacked && !existsSync(path);
    this.db = new Database(path, { strict: true });
    if (newFile) chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS practice_research (date TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS broker_binding (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), fingerprint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS broker_journal (date TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS delivery (
        key TEXT PRIMARY KEY, attempted_at INTEGER NOT NULL, status TEXT NOT NULL
      );
    `);
  }
  close() {
    this.db.close();
  }
  latest(): FxJournal | undefined {
    const row = this.db
      .query<
        { record: string },
        []
      >("SELECT record FROM practice_research ORDER BY date DESC LIMIT 1")
      .get();
    if (!row) return undefined;
    const record = JSON.parse(row.record) as FxJournal;
    record.decision = fxDecisionSchema.parse(record.decision);
    return record;
  }
  begin(history: FxFixing[], now: Date, account: BrokerSnapshot) {
    return this.db
      .transaction(() => {
        validateFreshFixing(history[0]!, now);
        const previous = this.latest();
        if (previous && previous.research.fixing.date >= history[0]!.date)
          return undefined;
        const record = researchAccount(previous, history, now, account);
        this.db.run("INSERT INTO practice_research VALUES (?, ?)", [
          history[0]!.date,
          JSON.stringify(record),
        ]);
        return record;
      })
      .immediate();
  }
  finish(date: string, decision: FxDecision, now: Date) {
    return this.db
      .transaction(() => {
        const record = this.latest();
        if (!record?.pending || record.research.fixing.date !== date)
          return undefined;
        record.decision = fxDecisionSchema.parse(decision);
        record.decidedAt = now.toISOString();
        record.pending = false;
        this.db.run("UPDATE practice_research SET record = ? WHERE date = ?", [
          JSON.stringify(record),
          date,
        ]);
        return record;
      })
      .immediate();
  }
  brokerBinding(): string | undefined {
    return this.db
      .query<
        { fingerprint: string },
        []
      >("SELECT fingerprint FROM broker_binding WHERE singleton = 1")
      .get()?.fingerprint;
  }
  bindBroker(fingerprint: string) {
    this.db.run("INSERT OR IGNORE INTO broker_binding VALUES (1, ?)", [
      fingerprint,
    ]);
    if (this.brokerBinding() !== fingerprint)
      throw new Error("Practice account differs from the bound account.");
  }
  brokerRecord(date: string): BrokerRecord | undefined {
    const row = this.db
      .query<
        { record: string },
        [string]
      >("SELECT record FROM broker_journal WHERE date = ?")
      .get(date);
    return row ? JSON.parse(row.record) : undefined;
  }
  pendingBrokerRecord(): BrokerRecord | undefined {
    const row = this.db
      .query<
        { record: string },
        []
      >("SELECT record FROM broker_journal WHERE json_extract(record, '$.status') = 'pending' ORDER BY date LIMIT 1")
      .get();
    return row ? JSON.parse(row.record) : undefined;
  }
  latestBrokerSnapshot(): BrokerSnapshot | undefined {
    const row = this.db
      .query<
        { record: string },
        []
      >("SELECT record FROM broker_journal WHERE json_extract(record, '$.snapshot') IS NOT NULL AND json_extract(record, '$.status') != 'pending' ORDER BY date DESC LIMIT 1")
      .get();
    return row ? (JSON.parse(row.record) as BrokerRecord).snapshot : undefined;
  }
  claimBroker(record: BrokerRecord): boolean {
    return this.db
      .transaction(() => {
        if (record.status === "pending" && this.pendingBrokerRecord())
          return false;
        return (
          this.db.run("INSERT OR IGNORE INTO broker_journal VALUES (?, ?)", [
            record.date,
            JSON.stringify(record),
          ]).changes === 1
        );
      })
      .immediate();
  }
  resolveBroker(record: BrokerRecord) {
    if (record.status === "pending") return;
    this.db.run(
      "UPDATE broker_journal SET record = ? WHERE date = ? AND json_extract(record, '$.status') = 'pending'",
      [JSON.stringify(record), record.date],
    );
  }

  // Claim before sending. Ambiguous network failures are not replayed, to avoid duplicate messages.
  hasDelivery(key: string) {
    return (
      this.db.query("SELECT 1 FROM delivery WHERE key = ?").get(key) !== null
    );
  }
  claimDelivery(key: string, now: number) {
    return (
      this.db.run("INSERT OR IGNORE INTO delivery VALUES (?, ?, 'attempted')", [
        key,
        now,
      ]).changes === 1
    );
  }
  finishDelivery(key: string, ok: boolean) {
    this.db.run("UPDATE delivery SET status = ? WHERE key = ?", [
      ok ? "sent" : "failed",
      key,
    ]);
  }
  pruneRelayClaims(now: number) {
    this.db.run(
      "DELETE FROM delivery WHERE key LIKE 'relay:%' AND attempted_at < ?",
      [now - 2 * 86400_000],
    );
  }
}

let store: FxLabStore | undefined;
export function getFxLabStore() {
  return (store ??= new FxLabStore(fxLabPath()));
}
