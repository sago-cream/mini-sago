import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { FxDecision } from "../../../contracts/fx-lab";
import { INITIAL_USD, hold, researchAccount } from "./account";
import { currencyMap, DAY_MS } from "./rates";
import { FxLabStore } from "./store";
import {
  formatPracticeReport,
  OandaPracticeClient,
  PracticeAccount,
  oandaPracticeConfig,
  planPracticeOrder,
} from "./oanda-practice";
import type { BrokerSnapshot } from "./broker-types";
import { runFxCycle } from "./job";

const accountId = "101-001-1234567-001";
const token = "dummy-practice-token";
const now = () => new Date("2026-06-25T17:00:00Z");
const history = (date = "2026-06-25") =>
  Array.from({ length: 25 }, (_, i) => ({
    date: new Date(Date.parse(date) - i * DAY_MS).toISOString().slice(0, 10),
    prices: { EUR: 1.1, GBP: 1.25, JPY: 0.007, CHF: 1.1 },
  }));
const buy: FxDecision = {
  action: "buy",
  currency: "EUR",
  notionalUsd: 250,
  rationale: "Test proposal",
};
const quotes = {
  EUR: { bid: 1.1, ask: 1.1001, time: now().toISOString() },
  GBP: { bid: 1.25, ask: 1.2501, time: now().toISOString() },
  JPY: { bid: 150, ask: 150.01, time: now().toISOString() },
  CHF: { bid: 0.9, ask: 0.9001, time: now().toISOString() },
};
const demoSnapshot = (): BrokerSnapshot => ({
  observedAt: now().toISOString(),
  nav: INITIAL_USD,
  balance: INITIAL_USD,
  unrealizedPl: 0,
  realizedPl: 0,
  financing: 0,
  commission: 0,
  grossUsd: 0,
  peakNav: INITIAL_USD,
  units: currencyMap(() => 0),
});
const sample = (decision: FxDecision, snapshot = demoSnapshot()) => ({
  ...researchAccount(undefined, history(), now(), snapshot),
  decision,
  pending: false,
  decidedAt: now().toISOString(),
});

type WireOrder = {
  instrument: string;
  units: string;
  type: string;
  timeInForce: string;
  positionFill: string;
  priceBound: string;
  clientExtensions: { id: string; tag: string };
  tradeClientExtensions?: { id: string; tag: string };
};
type WireTrade = {
  instrument: string;
  currentUnits: string;
  clientExtensions: { id?: string; tag: string };
};
function fakePractice(clock = now) {
  let trades: WireTrade[] = [];
  const posts: WireOrder[] = [];
  const requests: string[] = [];
  let wireOrder: WireOrder | undefined;
  const state = {
    lookupAvailable: true,
    loseResponse: false,
    stale: false,
    wrongCurrency: false,
    hedging: false,
    balance: 10000,
    pendingOrders: 0,
    reject: false,
    cancel: false,
  };
  const fetcher = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api-fxpractice.oanda.com");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer " + token,
    );
    const path = url.pathname.replace(`/v3/accounts/${accountId}`, "");
    requests.push(path);
    if (!path)
      return Response.json({
        account: {
          id: accountId,
          currency: state.wrongCurrency ? "EUR" : "USD",
          hedgingEnabled: state.hedging,
          NAV: String(state.balance),
          balance: String(state.balance),
          unrealizedPL: "0",
          pl: "0",
          financing: "0",
          commission: "0",
          pendingOrderCount: state.pendingOrders,
          openTradeCount: trades.length,
          trades,
        },
      });
    if (path === "/pricing")
      return Response.json({
        prices: [
          ["EUR_USD", quotes.EUR],
          ["GBP_USD", quotes.GBP],
          ["USD_JPY", quotes.JPY],
          ["USD_CHF", quotes.CHF],
        ].map(([instrument, price]) => ({
          instrument,
          time: state.stale
            ? new Date(clock().getTime() - 300_000).toISOString()
            : clock().toISOString(),
          tradeable: true,
          bids: [{ price: String((price as typeof quotes.EUR).bid) }],
          asks: [{ price: String((price as typeof quotes.EUR).ask) }],
        })),
      });
    if (path === "/orders" && init?.method === "POST") {
      wireOrder = (JSON.parse(String(init.body)) as { order: WireOrder }).order;
      posts.push(wireOrder);
      if (state.reject)
        return Response.json(
          {
            orderRejectTransaction: {
              type: "MARKET_ORDER_REJECT",
              clientExtensions: wireOrder.clientExtensions,
              rejectReason: "INSUFFICIENT_MARGIN",
            },
          },
          { status: 400 },
        );
      if (!state.cancel) {
        if (wireOrder.positionFill === "OPEN_ONLY")
          trades.push({
            instrument: wireOrder.instrument,
            currentUnits: wireOrder.units,
            clientExtensions: wireOrder.tradeClientExtensions!,
          });
        else {
          const trade = trades.find(
            (t) => t.instrument === wireOrder!.instrument,
          )!;
          trade.currentUnits = String(
            Number(trade.currentUnits) + Number(wireOrder.units),
          );
          trades = trades.filter((t) => Number(t.currentUnits) !== 0);
        }
      }
      if (state.loseResponse)
        throw new Error("network disconnected after accepted");
      return Response.json(
        { orderCreateTransaction: { id: "11" } },
        { status: 201 },
      );
    }
    if (path.startsWith("/orders/@")) {
      if (!state.lookupAvailable || !wireOrder)
        return new Response(null, { status: 404 });
      return Response.json({
        order: {
          ...wireOrder,
          id: "11",
          state: state.cancel ? "CANCELLED" : "FILLED",
          ...(state.cancel
            ? { cancellingTransactionID: "12" }
            : { fillingTransactionID: "12" }),
        },
      });
    }
    if (path === "/transactions/12")
      return Response.json({
        transaction: {
          id: "12",
          accountID: accountId,
          orderID: "11",
          clientOrderID: wireOrder!.clientExtensions.id,
          instrument: wireOrder!.instrument,
          units: wireOrder!.units,
          type: "ORDER_FILL",
          time: clock().toISOString(),
          fullVWAP: "1.1001",
          pl: "0",
          commission: "0",
          financing: "0",
          halfSpreadCost: "0.01",
        },
      });
    throw new Error("Unexpected practice request");
  }) as typeof fetch;
  const client = new OandaPracticeClient({ accountId, token }, fetcher);
  return {
    client,
    posts,
    requests,
    state,
    addTrade: (trade: WireTrade) => trades.push(trade),
  };
}

describe("broker-only FX Lab", () => {
  test("requires separate practice activation and a valid account ID", () => {
    expect(oandaPracticeConfig({})).toBeUndefined();
    expect(() =>
      oandaPracticeConfig({ MINISAGO_FX_LAB_PRACTICE_ENABLED: "true" }),
    ).toThrow();
    expect(
      () =>
        new OandaPracticeClient({ accountId: "https://live.example", token }),
    ).toThrow();
    expect(
      oandaPracticeConfig({
        MINISAGO_FX_LAB_PRACTICE_ENABLED: "true",
        MINISAGO_FX_LAB_OANDA_ACCOUNT_ID: accountId,
        MINISAGO_FX_LAB_OANDA_TOKEN: token,
      }),
    ).toEqual({ accountId, token });
  });

  test("sizes orders from the model's USD notional; caps exposure and permits reductions only", () => {
    const snapshot = demoSnapshot();
    const direct = planPracticeOrder(
      sample(buy),
      snapshot,
      quotes,
      "fingerprint",
    )!;
    expect(direct.units).toBe(227);
    expect(direct.positionFill).toBe("OPEN_ONLY");
    expect(direct.requestedUsd).toBe(250);
    expect(direct.estimatedNotionalUsd).toBeLessThanOrEqual(250);
    const inverse = planPracticeOrder(
      sample({ ...buy, currency: "JPY" }),
      snapshot,
      quotes,
      "fingerprint",
    )!;
    expect(inverse.instrument).toBe("USD_JPY");
    expect(inverse.units).toBe(-250);
    expect(
      planPracticeOrder(
        sample({ ...buy, action: "sell" }),
        snapshot,
        quotes,
        "fingerprint",
      ),
    ).toBeUndefined();
    snapshot.units.JPY = 50;
    const reduce = planPracticeOrder(
      sample({ ...buy, currency: "JPY", action: "sell" }),
      snapshot,
      quotes,
      "fingerprint",
    )!;
    expect(reduce.units).toBe(50);
    expect(reduce.positionFill).toBe("REDUCE_ONLY");
    snapshot.units.EUR = 1800;
    expect(
      planPracticeOrder(sample(buy), snapshot, quotes, "fingerprint"),
    ).toBeUndefined();
    snapshot.units.EUR = 0;
    snapshot.grossUsd = 5000;
    expect(
      planPracticeOrder(sample(buy), snapshot, quotes, "fingerprint"),
    ).toBeUndefined();
    snapshot.grossUsd = 0;
    snapshot.nav = 8500;
    expect(
      planPracticeOrder(sample(buy), snapshot, quotes, "fingerprint"),
    ).toBeUndefined();
    expect(() =>
      planPracticeOrder(
        sample({ ...buy, notionalUsd: 1001 }),
        snapshot,
        quotes,
        "fingerprint",
      ),
    ).toThrow();
  });

  test("uses practice broker as the account, executes one order after persisted sized decision, audits fill and fan-out", async () => {
    const store = new FxLabStore(":memory:");
    const fixture = fakePractice();
    const broker = new PracticeAccount(fixture.client, store, now);
    let calls = 0;
    const messages: string[] = [];
    const deps = {
      store,
      broker,
      now,
      destinations: () => [{ guildId: "g", channelId: "c" }],
      fetchHistory: async () => history(),
      propose: async () => {
        calls++;
        return buy;
      },
      deliver: async (_destination: unknown, message: string) => {
        messages.push(message);
      },
    };
    try {
      await runFxCycle(deps);
      await runFxCycle(deps);
      expect(calls).toBe(1);
      expect(fixture.posts).toHaveLength(1);
      expect(fixture.posts[0]).toMatchObject({
        instrument: "EUR_USD",
        units: "227",
        type: "MARKET",
        timeInForce: "FOK",
        positionFill: "OPEN_ONLY",
      });
      const result = store.brokerRecord("2026-06-25")!;
      expect(result.status).toBe("filled");
      expect(result.fill).toMatchObject({ units: 227, vwap: 1.1001 });
      expect(result.fill?.usdNotional).toBeCloseTo(249.7227);
      expect(result.snapshot?.units.EUR).toBe(227);
      expect(store.latest()?.decision.notionalUsd).toBe(250);
      expect(messages).toHaveLength(2);
      expect(messages.join("\n")).toContain("Proposal:");
      expect(messages.join("\n")).toContain("FILLED");
      expect(messages.join("\n")).not.toContain(token);
      expect(messages.join("\n")).not.toContain(accountId);
    } finally {
      store.close();
    }
  });

  test("ambiguous order is preserved across restart and reconciled, never replayed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "practice-fx-"));
    const path = join(dir, "lab.sqlite");
    let store = new FxLabStore(path);
    const fixture = fakePractice();
    fixture.state.loseResponse = true;
    fixture.state.lookupAvailable = false;
    let broker = new PracticeAccount(fixture.client, store, now);
    try {
      const snapshot = await broker.prepare();
      store.begin(history(), now(), snapshot);
      const record = store.finish("2026-06-25", buy, now())!;
      expect((await broker.execute(record, () => true)).status).toBe("pending");
      expect(fixture.posts).toHaveLength(1);
      store.close();
      store = new FxLabStore(path);
      broker = new PracticeAccount(fixture.client, store, now);
      expect((await broker.reconcile())?.status).toBe("pending");
      await expect(broker.prepare()).rejects.toThrow("Unresolved");
      expect((await broker.execute(record, () => true)).status).toBe("pending");
      fixture.state.lookupAvailable = true;
      expect((await broker.reconcile())?.status).toBe("filled");
      expect(store.pendingBrokerRecord()).toBeUndefined();
      expect(fixture.posts).toHaveLength(1);
      expect((await broker.prepare()).units.EUR).toBe(227);
    } finally {
      store.close();
      rmSync(dir, { recursive: true });
    }
  });

  test("never submits when disabled, expired, stale, or account is not dedicated; explicit reject/cancel are terminal", async () => {
    let current = now();
    const clock = () => current;
    const fixture = fakePractice(clock);
    const store = new FxLabStore(":memory:");
    const broker = new PracticeAccount(fixture.client, store, clock);
    const journal = async (date: string) => {
      current = new Date(date + "T17:00:00Z");
      const snapshot = await broker.prepare();
      store.begin(history(date), clock(), snapshot);
      return store.finish(date, buy, clock())!;
    };
    try {
      fixture.state.wrongCurrency = true;
      await expect(broker.prepare()).rejects.toThrow();
      fixture.state.wrongCurrency = false;
      fixture.state.balance = 100000;
      await expect(broker.prepare()).rejects.toThrow();
      fixture.state.balance = 10000;
      fixture.state.stale = true;
      await expect(broker.prepare()).rejects.toThrow();
      fixture.state.stale = false;
      fixture.state.pendingOrders = 1;
      await expect(broker.prepare()).rejects.toThrow();
      fixture.state.pendingOrders = 0;
      const record = await journal("2026-06-25");
      expect((await broker.execute(record, () => false)).status).toBe(
        "skipped",
      );
      expect(fixture.posts).toHaveLength(0);
      const expired = await journal("2026-06-26");
      current = new Date("2026-06-26T17:06:00Z");
      expect((await broker.execute(expired, () => true)).reason).toContain(
        "expired",
      );
      expect(fixture.posts).toHaveLength(0);
      const next = await journal("2026-06-27");
      fixture.state.reject = true;
      expect((await broker.execute(next, () => true)).status).toBe("rejected");
      expect(store.pendingBrokerRecord()).toBeUndefined();
      expect(fixture.posts).toHaveLength(1);
      fixture.state.reject = false;
      fixture.state.cancel = true;
      const third = await journal("2026-06-28");
      expect((await broker.execute(third, () => true)).status).toBe(
        "cancelled",
      );
      expect(fixture.posts).toHaveLength(2);
      expect(formatPracticeReport(store.brokerRecord("2026-06-28")!)).toContain(
        "CANCELLED",
      );
      fixture.addTrade({
        instrument: "EUR_USD",
        currentUnits: "5",
        clientExtensions: { tag: "manual" },
      });
      await expect(broker.prepare()).rejects.toThrow("Unexpected position");
    } finally {
      store.close();
    }
  });

  test("bound account cannot be changed and an unjournaled proposal cannot submit", async () => {
    const store = new FxLabStore(":memory:");
    const fixture = fakePractice();
    const broker = new PracticeAccount(fixture.client, store, now);
    try {
      await broker.prepare();
      await expect(broker.execute(sample(buy), () => true)).rejects.toThrow(
        "No finalized",
      );
      const other = new OandaPracticeClient(
        { accountId: "101-001-9876543-001", token },
        (async () => {
          throw new Error("Must not contact another account");
        }) as unknown as typeof fetch,
      );
      await expect(
        new PracticeAccount(other, store, now).prepare(),
      ).rejects.toThrow("bound account");
      expect(fixture.posts).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  test("legacy simulated journal is retained but never becomes broker account state", () => {
    const dir = mkdtempSync(join(tmpdir(), "practice-legacy-"));
    const path = join(dir, "lab.sqlite");
    const db = new Database(path);
    db.exec(
      "CREATE TABLE journal (date TEXT PRIMARY KEY, record TEXT NOT NULL); INSERT INTO journal VALUES ('2026-06-25', '{}');",
    );
    db.close();
    const store = new FxLabStore(path);
    try {
      expect(store.latest()).toBeUndefined();
      expect(store.brokerBinding()).toBeUndefined();
      const read = new Database(path, { readonly: true });
      expect(read.query("SELECT record FROM journal").get()).toEqual({
        record: "{}",
      });
      read.close();
    } finally {
      store.close();
      rmSync(dir, { recursive: true });
    }
  });
});
