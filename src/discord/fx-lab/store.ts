import {
  cycleKey,
  nextReviewAt,
  reviewLimit,
  trigger,
  drawdown,
  MINUTE,
  type Mark,
  type Signals,
  type Review,
} from "./intraday";
import { getServiceSubscriptionStore } from "../service-subscriptions";
import type { BrokerRecord, BrokerSnapshot } from "./broker-types";
import { strategySchema, type FxStrategy } from "./strategy";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  FX_CURRENCIES,
  fxDecisionSchema,
  type FxDecision,
} from "../../../contracts/fx-lab";
import { researchAccount, type FxJournal } from "./account";
import { validateFreshFixing, type FxFixing } from "./rates";

export function fxLabEnabled() {
  return (
    process.env.MINISAGO_FX_LAB_ENABLED === "true" &&
    getServiceSubscriptionStore().enabled("fx_lab") !== false
  );
}
function fxLabPath(env = process.env) {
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
      CREATE TABLE IF NOT EXISTS fx_marks (at INTEGER PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS practice_research (date TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS broker_binding (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), fingerprint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS broker_journal (date TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS fx_buy_times ON broker_journal(json_extract(record,'$.intent.submittedAt'))
        WHERE json_extract(record,'$.intent.submittedAt') IS NOT NULL AND json_extract(record,'$.intent.positionId') IS NULL;
      CREATE TABLE IF NOT EXISTS fx_announcements (event TEXT PRIMARY KEY, at INTEGER, content TEXT);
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
    if (record.strategy)
      record.strategy = strategySchema.parse(record.strategy);
    return record;
  }
  // Rebuild a small chronological thread from committed reviews only. Older
  // turns stay searchable without retaining a second copy of broker snapshots.
  conversation() {
    return this.db
      .query<{ record: string; status: string }, []>(
        `
      SELECT p.record,json_extract(b.record,'$.status') status
      FROM practice_research p JOIN broker_journal b USING(date)
      WHERE json_extract(p.record,'$.pending')=0 ORDER BY p.date DESC LIMIT 3`,
      )
      .all()
      .reverse()
      .map((row) => {
        const { observedAt, signals, decision } = JSON.parse(
          row.record,
        ) as FxJournal;
        return {
          observation: JSON.stringify({
            observedAt,
            trigger: signals?.trigger,
            prices: signals?.usdPerUnit,
          }),
          reply: JSON.stringify({
            action: decision.action,
            currency: decision.currency,
            why: decision.rationale.slice(0, 200),
            note: decision.nextReview?.note.slice(0, 160),
          }),
          outcome: row.status,
        };
      });
  }
  recall(keyword = "", limit = 6) {
    return this.db
      .query<{ at: string; note: string }, [string, number]>(
        `
      SELECT p.date at,j.value note FROM practice_research p,json_each(p.record,'$.memories') j
      WHERE instr(lower(j.value),lower(?))>0 ORDER BY p.date DESC,j.key DESC LIMIT ?`,
      )
      .all(keyword, limit);
  }
  announcements(limit = 6) {
    return this.db
      .query<
        { at: number; content: string },
        [number]
      >("SELECT at,content FROM fx_announcements ORDER BY at DESC LIMIT ?")
      .all(limit);
  }
  // Share only decision notes and verified outcomes. Never serialize broker
  // identifiers, credentials, Discord messages or earlier research inputs.
  experience(
    account: BrokerSnapshot,
    query?: {
      currency?: string;
      fillsOnly: boolean;
      before: string;
      limit: number;
    },
  ) {
    const read = (where: string, params: string[], limit: number) =>
      this.db
        .query<
          { decision: string; result: string; date: string },
          (string | number)[]
        >(
          `
        SELECT p.date, json_extract(p.record,'$.decision') decision,b.record result
        FROM practice_research p JOIN broker_journal b USING(date)
        WHERE ${where} ORDER BY p.date DESC LIMIT ?`,
        )
        .all(...params, limit);
    const recent = query
      ? read(
          [
            "p.date < ?",
            ...(query.currency
              ? ["json_extract(p.record,'$.decision.currency')=?"]
              : []),
            ...(query.fillsOnly
              ? ["json_extract(b.record,'$.status')='filled'"]
              : []),
          ].join(" AND "),
          [query.before, ...(query.currency ? [query.currency] : [])],
          query.limit,
        )
      : read("1", [], 3);
    const fills = query
      ? []
      : read("json_extract(b.record,'$.status')='filled'", [], 3);
    const entries = query
      ? []
      : FX_CURRENCIES.flatMap((c) =>
          account.units[c] > 0
            ? read(
                "json_extract(b.record,'$.status')='filled' AND json_extract(p.record,'$.decision.action')='buy' AND json_extract(p.record,'$.decision.currency')=?",
                [c],
                1,
              )
            : [],
        );
    const notes = new Map(
      [...entries, ...recent, ...fills].map((row) => [row.date, row]),
    );
    return Array.from(notes.values(), (row) => {
      const decision = JSON.parse(row.decision) as FxDecision;
      const { status, fill, reason, snapshot } = JSON.parse(
        row.result,
      ) as BrokerRecord;
      return {
        at: row.date,
        action: decision.action,
        currency: decision.currency,
        why: decision.rationale.slice(0, 240),
        ...(query ? { requestedUsd: decision.notionalUsd } : {}),
        status,
        ...(fill
          ? {
              price: fill.vwap,
              usd: fill.usdNotional,
              commission: fill.commission,
              commissionScope: fill.commissionScope ?? "deal",
              swap: fill.swap,
              grossProfit: fill.grossProfit,
              slippagePips: fill.slippagePips,
            }
          : status !== "hold"
            ? { reason }
            : {}),
        nav: snapshot?.nav,
      };
    });
  }

  portfolio() {
    const journal = this.latest();
    const mark = this.markBefore(Date.now());
    const latest = this.latestBrokerSnapshot() ?? journal?.account;
    const account =
      mark?.account &&
      (!latest ||
        Date.parse(mark.account.observedAt) > Date.parse(latest.observedAt))
        ? mark.account
        : latest;
    if (!account) return;
    const {
      observedAt,
      nav,
      balance,
      units,
      unrealizedPl,
      openSwap,
      openCommission,
      grossUsd,
      peakNav,
      netBalanceChange,
    } = account;
    const history = this.db
      .query<{ day: string; nav: number }, []>(
        // Seek to the last mark before each UTC midnight, skipping missing days.
        `WITH RECURSIVE closes(at) AS (
          SELECT max(at) FROM fx_marks
          UNION ALL
          SELECT (SELECT max(at) FROM fx_marks
                  WHERE at < unixepoch(c.at/1000,'unixepoch','start of day') * 1000)
          FROM closes c WHERE c.at IS NOT NULL
          LIMIT 7
        )
        SELECT date(m.at/1000,'unixepoch') day, json_extract(m.record,'$.nav') nav
        FROM closes c JOIN fx_marks m ON m.at = c.at
        ORDER BY m.at DESC`,
      )
      .all()
      .map(({ day, nav }) => ({ day, nav }));
    const due = journal && nextReviewAt(journal);
    return {
      nextReview: due
        ? {
            reviewAtOrAfter: new Date(due).toISOString(),
            watches: journal?.decision.nextReview?.watches,
            referenceUsdPerUnit: journal?.signals?.usdPerUnit,
          }
        : undefined,
      observedAt,
      nav,
      balance,
      units,
      unrealizedPl,
      openSwap,
      openCommission,
      grossUsd,
      netBalanceChange,
      drawdownPct: 100 * (1 - nav / peakNav),
      history,
      benchmark: journal?.benchmark,
      benchmarkDate: journal?.research.fixing.date,
      pending: !!this.pendingBrokerRecord(),
      decisions: this.experience(account),
    };
  }

  mark(mark: Mark) {
    this.db.run("INSERT OR IGNORE INTO fx_marks VALUES (?,?)", [
      mark.at,
      JSON.stringify(mark),
    ]);
    this.db.run("DELETE FROM fx_marks WHERE at < ?", [mark.at - 15 * 86400000]);
  }
  markBefore(at: number): Mark | undefined {
    const row = this.db
      .query<
        { record: string },
        [number]
      >("SELECT record FROM fx_marks WHERE at<=? ORDER BY at DESC LIMIT 1")
      .get(at);
    return row ? JSON.parse(row.record) : undefined;
  }
  candles(currency: string, end: number, minutes: number, count: number) {
    const size = minutes * MINUTE;
    // Bins end at the requested observation, excluding the left boundary.
    const rows = this.db
      .query<
        { at: number; price: number },
        [string, number, number]
      >("SELECT at,json_extract(record,?) price FROM fx_marks WHERE at>? AND at<=? ORDER BY at")
      .all("$.prices." + currency, end - size * count, end);
    const bars = Array.from({ length: count }, (_, i) => ({
      through: new Date(end - (count - 1 - i) * size).toISOString(),
      samples: 0,
      open: undefined as number | undefined,
      high: undefined as number | undefined,
      low: undefined as number | undefined,
      close: undefined as number | undefined,
    }));
    for (const { at, price } of rows) {
      const bar = bars[count - 1 - Math.floor((end - at) / size)]!;
      bar.samples++;
      bar.open ??= price;
      bar.close = price;
      bar.high = Math.max(bar.high ?? price, price);
      bar.low = Math.min(bar.low ?? price, price);
    }
    return bars;
  }
  reviewCount(day: string) {
    return this.db
      .query<
        { n: number },
        [string]
      >("SELECT count(*) n FROM practice_research WHERE date LIKE ?")
      .get(day + "%")!.n;
  }
  moveCount(day: string) {
    return this.db
      .query<
        { n: number },
        [string]
      >("SELECT count(*) n FROM practice_research WHERE date LIKE ? AND json_extract(record,'$.signals.trigger')='move'")
      .get(day + "%")!.n;
  }
  performance(from: number, through: number) {
    // Extract only numeric metrics, never return the private account snapshot.
    const marks = this.db
      .query<
        { at: number; nav: number; peak: number },
        [number, number]
      >("SELECT at,json_extract(record,'$.nav') nav,json_extract(record,'$.peak') peak FROM fx_marks WHERE at BETWEEN ? AND ? ORDER BY at")
      .all(from, through);
    if (!marks.length) return;
    const first = marks[0]!,
      last = marks.at(-1)!;
    return {
      samples: marks.length,
      start: new Date(first.at).toISOString(),
      end: new Date(last.at).toISOString(),
      startNav: first.nav,
      endNav: last.nav,
      changeUsd: last.nav - first.nav,
      returnPct: first.nav > 0 ? 100 * (last.nav / first.nav - 1) : null,
      worstDrawdownPct: marks.reduce(
        (worst, m) => Math.max(worst, 100 * (1 - m.nav / m.peak)),
        0,
      ),
    };
  }
  private reviews = new Map<string, Review | undefined>();
  review(from: string, until: string): Review | undefined {
    const key = from + "/" + until;
    if (this.reviews.has(key)) return this.reviews.get(key);
    const result = this.summarize(from, until);
    if (this.reviews.size >= 4) this.reviews.clear();
    this.reviews.set(key, result);
    return result;
  }
  private summarize(from: string, until: string): Review | undefined {
    const marks = this.db
      .query<{ record: string }, [number, number]>(
        "SELECT record FROM fx_marks WHERE at>=? AND at<? ORDER BY at",
      )
      .all(Date.parse(from), Date.parse(until))
      .map((row) => JSON.parse(row.record) as Mark);
    if (!marks.length) return;
    const rows = this.db
      .query<
        { status: string },
        [string, string]
      >("SELECT json_extract(record,'$.status') status FROM broker_journal WHERE date>=? AND date<?")
      .all(from, until);
    return {
      from,
      until,
      startNav: marks[0]!.nav,
      endNav: marks.at(-1)!.nav,
      decisions: rows.length,
      holds: rows.filter((r) => r.status === "hold").length,
      fills: rows.filter((r) => r.status === "filled").length,
      worstDrawdownPct: Math.max(...marks.map(drawdown)),
    };
  }
  begin(
    history: FxFixing[],
    now: Date,
    account: BrokerSnapshot,
    signals?: Signals,
  ) {
    return this.db
      .transaction(() => {
        validateFreshFixing(history[0]!, now);
        const previous = this.latest();
        const key = signals?.key ?? history[0]!.date;
        if (
          previous &&
          (cycleKey(previous) >= key ||
            previous.research.fixing.date > history[0]!.date)
        )
          return;
        if (
          signals &&
          (key !== now.toISOString().slice(0, 16) ||
            this.reviewCount(key.slice(0, 10)) >= reviewLimit() ||
            ((previous?.decision.nextReview ||
              signals.trigger === "strategy") &&
              (!signals.usdPerUnit ||
                trigger(
                  { at: +now, prices: signals.usdPerUnit, nav: account.nav },
                  previous,
                  0,
                ) !== signals.trigger)) ||
            (previous &&
              signals.trigger !== "strategy" &&
              !previous.decision.nextReview &&
              (+now - Date.parse(previous.observedAt) < 15 * MINUTE ||
                (signals.trigger === "hourly" &&
                  previous.observedAt.slice(0, 13) === key.slice(0, 13)))) ||
            (signals.trigger === "move" &&
              this.moveCount(key.slice(0, 10)) >= 4))
        )
          return undefined;
        const record = researchAccount(previous, history, now, account);
        record.signals = signals;
        this.db.run("INSERT INTO practice_research VALUES (?, ?)", [
          key,
          JSON.stringify(record),
        ]);
        return record;
      })
      .immediate();
  }
  finish(
    date: string,
    decision: FxDecision,
    now: Date,
    draft?: Pick<FxJournal, "memories" | "commentary" | "strategy">,
  ) {
    return this.db
      .transaction(() => {
        const record = this.latest();
        if (!record?.pending || cycleKey(record) !== date) return undefined;
        record.decision = fxDecisionSchema.parse(decision);
        record.decidedAt = now.toISOString();
        record.pending = false;
        if (draft?.strategy)
          record.strategy = strategySchema.parse(draft.strategy);
        if (draft?.commentary) record.commentary = draft.commentary;
        if (draft?.memories?.length) record.memories = draft.memories;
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
  buyActivity(at: number) {
    const through = new Date(at).toISOString();
    const since = new Date(at - 86400000).toISOString();
    const buys = `FROM broker_journal WHERE json_extract(record,'$.intent.submittedAt') IS NOT NULL
        AND json_extract(record,'$.intent.positionId') IS NULL
        AND json_extract(record,'$.intent.submittedAt') <= ?`;
    return this.db
      .query<
        { attempts24h: number; lastBuyAttempt: string | null },
        [string, string, string]
      >(
        `SELECT (SELECT count(*) ${buys} AND json_extract(record,'$.intent.submittedAt') > ?) AS attempts24h,
       (SELECT max(json_extract(record,'$.intent.submittedAt')) ${buys}) AS lastBuyAttempt`,
      )
      .get(through, since, through)!;
  }
  buyWindowOpen(at: number, strategy: FxStrategy) {
    const { attempts24h, lastBuyAttempt } = this.buyActivity(at);
    return (
      (strategy.maxBuys24h === undefined ||
        attempts24h < strategy.maxBuys24h) &&
      (!lastBuyAttempt ||
        at - Date.parse(lastBuyAttempt) >=
          (strategy.minBuyMinutes ?? 0) * MINUTE)
    );
  }
  claimBroker(record: BrokerRecord): boolean {
    return this.db
      .transaction(() => {
        if (record.status === "pending" && this.pendingBrokerRecord())
          return false;
        if (record.status === "pending" && record.intent) {
          const at = Date.parse(record.intent.submittedAt);
          if (
            record.intent.positionId === undefined &&
            !this.buyWindowOpen(at, this.latest()?.strategy ?? {})
          )
            return false;
        }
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

  deferCommentary(key: string, now: number) {
    // No send yet. Never replace an attempted delivery or reset its nonce window.
    this.db.run("INSERT OR IGNORE INTO delivery VALUES (?, ?, 'deferred')", [
      key,
      now,
    ]);
  }

  missedCommentary(channelId: string, latest: string, now: number) {
    // Bound catch-up to three earlier reports from the past day per channel.
    return this.db
      .query<
        { date: string; content: string },
        [string, string, string, number, number, number]
      >(
        `
      SELECT r.date, json_extract(r.record,'$.commentary') AS content
      FROM practice_research r JOIN delivery d ON d.key='report:commentary:' || r.date || ':' || ?
      WHERE r.date >= ? AND r.date < ? AND (
        (d.status='deferred' AND d.attempted_at >= ?) OR
        (d.status='failed' AND d.attempted_at BETWEEN ? AND ?)
      ) ORDER BY (d.status='failed') DESC, d.attempted_at, r.date LIMIT 3`,
      )
      .all(
        channelId,
        new Date(now - 86400000).toISOString().slice(0, 16),
        latest,
        now - 86400000,
        now - 120000,
        now - 30000,
      );
  }

  // Retry a failed report once in Discord's short nonce deduplication window.
  // A stale attempt could already have been delivered before a crash.
  reportDue(key: string, now: number) {
    const row = this.db
      .query<
        { status: string; attempted_at: number },
        [string]
      >("SELECT status, attempted_at FROM delivery WHERE key=?")
      .get(key);
    if (!row || row.status === "deferred") return true;
    const age = now - row.attempted_at;
    return row.status === "failed" && age >= 30000 && age <= 120000;
  }
  claimReport(key: string, now: number) {
    if (this.claimDelivery(key, now)) return true;
    if (
      this.db.run(
        "UPDATE delivery SET status='attempted', attempted_at=? WHERE key=? AND status='deferred'",
        [now, key],
      ).changes === 1
    )
      return true;
    return (
      this.db.run(
        "UPDATE delivery SET status='retrying' WHERE key=? AND status='failed' AND attempted_at BETWEEN ? AND ?",
        [key, now - 120000, now - 30000],
      ).changes === 1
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
  finishDelivery(
    key: string,
    ok: boolean,
    report?: { event: string; at: number; content: string },
  ) {
    if (ok && report)
      this.db.run("INSERT OR IGNORE INTO fx_announcements VALUES(?,?,?)", [
        report.event,
        report.at,
        report.content,
      ]);
    this.db.run(
      "UPDATE delivery SET status = CASE WHEN status='retrying' AND ?='failed' THEN 'exhausted' ELSE ? END WHERE key = ?",
      [ok ? "sent" : "failed", ok ? "sent" : "failed", key],
    );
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
