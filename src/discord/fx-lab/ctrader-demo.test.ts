import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { FxDecision } from "../../../contracts/fx-lab";
import { INITIAL_USD, researchAccount } from "./account";
import { currencyMap, DAY_MS } from "./rates";
import { FxLabStore } from "./store";
import {
  CTraderDemoClient,
  PracticeAccount,
  planPracticeOrder,
  type DemoMarketState,
} from "./ctrader-demo";
import {
  CTraderDemoWire,
  CTraderValidationRejection,
  CTraderTokenProvider,
  ctraderDemoConfig,
  DEMO_SOCKET_URL,
  type DemoConfig,
  type DemoWire,
  type WirePayload,
} from "./ctrader-transport";
import { runFxCycle } from "./job";

const accountId = 12345678;
const config: DemoConfig = {
  accountId,
  clientId: "dummy-client",
  clientSecret: "dummy-secret",
  refreshToken: "dummy-refresh",
  tokenFile: "/unused",
};
const now = () => new Date("2026-06-25T17:00:00Z");
const history = (date = "2026-06-25") =>
  Array.from({ length: 25 }, (_, i) => ({
    date: new Date(Date.parse(date) - i * DAY_MS).toISOString().slice(0, 10),
    prices: { EUR: 1.1, GBP: 1.25, JPY: 0.007, CHF: 1.1 },
  }));
const buy: FxDecision = {
  action: "buy",
  currency: "EUR",
  notionalUsd: 1800,
  rationale: "測試決策",
};
const market = (time: Date): DemoMarketState["market"] => {
  const common = {
    minVolume: 100_000,
    maxVolume: 10_000_000,
    stepVolume: 100_000,
    digits: 5,
    bidTime: time.getTime(),
    askTime: time.getTime(),
  };
  return {
    EUR: { ...common, id: 101, bid: 1.1, ask: 1.1001 },
    GBP: { ...common, id: 102, bid: 1.25, ask: 1.2501 },
    JPY: { ...common, id: 103, bid: 150, ask: 150.01, digits: 3 },
    CHF: { ...common, id: 104, bid: 0.9, ask: 0.9001 },
  };
};
const sampleState = (): DemoMarketState => ({
  market: market(now()),
  positions: [],
  snapshot: {
    observedAt: now().toISOString(),
    nav: INITIAL_USD,
    balance: INITIAL_USD,
    unrealizedPl: 0,
    netBalanceChange: 0,
    openSwap: 0,
    openCommission: 0,
    grossUsd: 0,
    peakNav: INITIAL_USD,
    units: currencyMap(() => 0),
    minNotionalUsd: currencyMap(() => 1000),
  },
});
const sample = (decision: FxDecision, state = sampleState()) => ({
  ...researchAccount(undefined, history(), now(), state.snapshot),
  decision,
  pending: false,
  decidedAt: now().toISOString(),
});

type FixturePosition = {
  positionId: number;
  positionStatus: number;
  swap: number;
  commission: number;
  moneyDigits: number;
  tradeData: {
    symbolId: number;
    volume: number;
    tradeSide: number;
    label: string;
    openTimestamp: number;
  };
};
function fakeBroker(clock = now) {
  let positions: FixturePosition[] = [];
  const orders: WirePayload[] = [];
  const deals = new Map<number, WirePayload[]>();
  const requests: Array<{
    type: number;
    payload: WirePayload;
    clientMsgId?: string;
  }> = [];
  const state = {
    isLive: false,
    permissionScope: 1,
    balance: 1_000_000,
    usd: true,
    pendingOrders: false,
    stale: false,
    lookupAvailable: true,
    loseResponse: false,
    reject: false,
    validationReject: false,
    cancel: false,
    cashFlow: false,
  };
  const prices = () => market(clock());
  const wire: DemoWire = {
    close() {},
    async waitQuotes(ids) {
      const all = Object.values(prices());
      return new Map(
        ids.map((id) => {
          const q = all.find((s) => s.id === id)!;
          return [
            id,
            {
              ...q,
              bidTime: q.bidTime - (state.stale ? 300_000 : 0),
              askTime: q.askTime - (state.stale ? 300_000 : 0),
            },
          ];
        }),
      );
    },
    async request(type, expected, payload, clientMsgId) {
      requests.push({ type, payload, clientMsgId });
      if (type === 2100) {
        expect(expected).toBe(2101);
        return {};
      }
      if (type === 2149)
        return {
          permissionScope: state.permissionScope,
          ctidTraderAccount: [
            { ctidTraderAccountId: accountId, isLive: state.isLive },
          ],
        };
      expect(payload.ctidTraderAccountId).toBe(accountId);
      const response = (value: WirePayload = {}) => ({
        ctidTraderAccountId: accountId,
        ...value,
      });
      switch (type) {
        case 2102:
          return response();
        case 2112:
          return response({
            asset: ["USD", "EUR", "GBP", "JPY", "CHF"].map((name, i) => ({
              name,
              assetId: i + 1,
            })),
          });
        case 2114:
          return response({
            symbol: [
              {
                symbolName: "EURUSD",
                symbolId: 101,
                baseAssetId: 2,
                quoteAssetId: 1,
              },
              {
                symbolName: "GBPUSD",
                symbolId: 102,
                baseAssetId: 3,
                quoteAssetId: 1,
              },
              {
                symbolName: "USDJPY",
                symbolId: 103,
                baseAssetId: 1,
                quoteAssetId: 4,
              },
              {
                symbolName: "USDCHF",
                symbolId: 104,
                baseAssetId: 1,
                quoteAssetId: 5,
              },
            ],
          });
        case 2116:
          return response({
            symbol: Object.values(prices()).map((s) => ({
              ...s,
              symbolId: s.id,
            })),
          });
        case 2127:
          expect(payload.subscribeToSpotTimestamp).toBe(true);
          return response();
        case 2121:
          return response({
            trader: {
              ctidTraderAccountId: accountId,
              depositAssetId: state.usd ? 1 : 2,
              balance: state.balance,
              moneyDigits: 2,
              accountType: 0,
            },
          });
        case 2124:
          return response({
            position: positions,
            order: state.pendingOrders ? [{}] : [],
          });
        case 2187:
          return response({
            moneyDigits: 2,
            positionUnrealizedPnL: positions.map((p) => ({
              positionId: p.positionId,
              netUnrealizedPnL: -20,
            })),
          });
        case 2143:
          return response({
            depositWithdraw: state.cashFlow ? [{ operationType: 0 }] : [],
          });
        case 2106:
        case 2111: {
          if (state.validationReject) throw new CTraderValidationRejection();
          const closePos =
            type === 2111
              ? positions.find((p) => p.positionId === payload.positionId)
              : undefined;
          if (type === 2111 && !closePos) throw new Error("Unknown position");
          const symbolId =
            closePos?.tradeData.symbolId ?? Number(payload.symbolId);
          const tradeSide = closePos
            ? closePos.tradeData.tradeSide === 1
              ? 2
              : 1
            : Number(payload.tradeSide);
          const volume = Number(payload.volume);
          const orderId = 1000 + orders.length;
          const positionId = closePos?.positionId ?? orderId + 10000;
          const status = state.reject ? 3 : state.cancel ? 5 : 2;
          const order = {
            orderId,
            positionId,
            closingOrder: Boolean(closePos),
            clientOrderId: type === 2106 ? payload.clientOrderId : undefined,
            tradeData: { symbolId, tradeSide, volume },
            orderStatus: status,
            executedVolume: status === 2 ? volume : 0,
            utcLastUpdateTimestamp: clock().getTime(),
          };
          orders.push(order);
          if (status === 2) {
            if (closePos) {
              closePos.tradeData.volume -= volume;
              positions = positions.filter((p) => p.tradeData.volume > 0);
            } else
              positions.push({
                positionId,
                positionStatus: 1,
                swap: 0,
                commission: -100,
                moneyDigits: 2,
                tradeData: {
                  symbolId,
                  tradeSide,
                  volume,
                  label: String(payload.label),
                  openTimestamp: clock().getTime(),
                },
              });
            state.balance -= 100;
            const q = Object.values(prices()).find((s) => s.id === symbolId)!;
            deals.set(orderId, [
              {
                dealId: orderId + 100,
                orderId,
                positionId,
                symbolId,
                tradeSide,
                filledVolume: volume,
                dealStatus: 2,
                executionPrice: tradeSide === 1 ? q.ask : q.bid,
                executionTimestamp: clock().getTime(),
                moneyDigits: 2,
                commission: -100,
                ...(closePos
                  ? {
                      closePositionDetail: {
                        grossProfit: 0,
                        swap: 0,
                        moneyDigits: 2,
                      },
                    }
                  : {}),
              },
            ]);
          }
          if (state.loseResponse)
            throw new Error("Connection lost after order");
          return response({ order });
        }
        case 2175:
          return response({
            hasMore: false,
            order: state.lookupAvailable
              ? orders.filter(
                  (o) =>
                    Number(o.utcLastUpdateTimestamp) >=
                    Number(payload.fromTimestamp),
                )
              : [],
          });
        case 2181:
          return response({
            order: orders.find((o) => o.orderId === payload.orderId),
            deal: deals.get(Number(payload.orderId)) ?? [],
          });
        default:
          throw new Error("Unexpected message type: " + type);
      }
    },
  };
  const client = new CTraderDemoClient(
    config,
    { accessToken: async () => "dummy-access" },
    async (id) => {
      expect(id).toBe(accountId);
      return wire;
    },
  );
  return {
    client,
    state,
    requests,
    orders,
    addManualPosition: () =>
      positions.push({
        positionId: 999,
        positionStatus: 1,
        swap: 0,
        commission: 0,
        moneyDigits: 2,
        tradeData: {
          symbolId: 101,
          tradeSide: 1,
          volume: 100_000,
          label: "manual",
          openTimestamp: clock().getTime(),
        },
      }),
  };
}

describe("cTrader demo-only FX Lab", () => {
  test("demo configuration requires explicit activation and credentials", () => {
    expect(ctraderDemoConfig({})).toBeUndefined();
    expect(() =>
      ctraderDemoConfig({ MINISAGO_FX_LAB_PRACTICE_ENABLED: "true" }),
    ).toThrow();
    expect(
      ctraderDemoConfig({
        MINISAGO_FX_LAB_PRACTICE_ENABLED: "true",
        MINISAGO_FX_LAB_CTRADER_ACCOUNT_ID: String(accountId),
        MINISAGO_FX_LAB_CTRADER_CLIENT_ID: config.clientId,
        MINISAGO_FX_LAB_CTRADER_CLIENT_SECRET: config.clientSecret,
        MINISAGO_FX_LAB_CTRADER_REFRESH_TOKEN: config.refreshToken,
      })?.accountId,
    ).toBe(accountId);
  });
  test("broker minimum and step sizes are respected; cannot exceed caps or open a short", () => {
    const state = sampleState();
    const direct = planPracticeOrder(sample(buy), state, "fingerprint", now())!;
    expect(direct.volume).toBe(100_000);
    expect(direct.side).toBe(1);
    expect(direct.estimatedNotionalUsd).toBeLessThanOrEqual(1800);
    expect(
      planPracticeOrder(
        sample({ ...buy, notionalUsd: 250 }),
        state,
        "fingerprint",
        now(),
      ),
    ).toBeUndefined();
    const inverse = planPracticeOrder(
      sample({ ...buy, currency: "JPY", notionalUsd: 1000 }),
      state,
      "fingerprint",
      now(),
    )!;
    expect(inverse.side).toBe(2);
    expect(inverse.volume).toBe(100_000);
    const sell = { ...buy, action: "sell" as const, currency: "JPY" as const };
    expect(
      planPracticeOrder(sample(sell), state, "fingerprint", now()),
    ).toBeUndefined();
    state.snapshot.units.JPY = 1000;
    state.positions = [
      { id: 555, currency: "JPY", volume: 100_000, openTime: 1 },
    ];
    const close = planPracticeOrder(sample(sell), state, "fingerprint", now())!;
    expect(close.positionId).toBe(555);
    expect(close.side).toBe(1);
    expect(close.volume).toBe(100_000);
    state.snapshot.units.EUR = 1800;
    state.snapshot.grossUsd = 5000;
    state.snapshot.nav = 8500;
    const proposal = sample({ ...buy, notionalUsd: 8000 });
    const order = (strategy = {}) =>
      planPracticeOrder({ ...proposal, strategy }, state, "fingerprint", now());
    expect(order()?.volume).toBe(700_000);
    expect(order({ maxBuyUsd: 2500 })?.volume).toBe(200_000);
    expect(order({ maxCurrencyPct: 20 })).toBeUndefined();
    expect(order({ maxGrossPct: 50 })).toBeUndefined();
    expect(order({ pauseAtDrawdownPct: 15 })).toBeUndefined();
    expect(order({ pauseAtDrawdownPct: 16 })).toBeDefined();
    expect(order({ maxSpreadPct: 0.001 })).toBeUndefined();
    expect(
      planPracticeOrder(
        { ...sample(sell), strategy: { maxBuyUsd: 0, pauseAtDrawdownPct: 1 } },
        state,
        "fingerprint",
        now(),
      )?.positionId,
    ).toBe(555);
  });
  test("one demo market-range order after journaled decision; confirms broker equity and exact deal", async () => {
    const store = new FxLabStore(":memory:");
    const fixture = fakeBroker();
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
      deliver: async (_d: unknown, text: string) => {
        messages.push(text);
      },
    };
    try {
      await runFxCycle(deps);
      await runFxCycle(deps);
      expect(calls).toBe(1);
      expect(fixture.requests.filter((r) => r.type === 2106)).toHaveLength(1);
      expect(
        fixture.requests.find((r) => r.type === 2106)?.payload,
      ).toMatchObject({
        symbolId: 101,
        tradeSide: 1,
        volume: 100_000,
        orderType: 5,
        timeInForce: 4,
        label: "minisago-fx-lab",
      });
      const result = store.brokerRecord("2026-06-25T17:00")!;
      expect(result.status).toBe("filled");
      expect(result.fill).toMatchObject({
        volume: 100_000,
        vwap: 1.1001,
        dealIds: ["1100"],
      });
      expect(result.snapshot?.nav).toBeCloseTo(9998.8);
      expect(result.snapshot?.units.EUR).toBe(1000);
      expect(store.latest()?.decision.notionalUsd).toBe(1800);
      expect(
        store
          .latest()
          ?.account.options?.some(
            (o) => o.action === "buy" && o.currency === "EUR",
          ),
      ).toBe(true);
      expect(result.fill?.slippagePips).toBeDefined();
      expect((await broker.observe()).account.options).toContainEqual(
        expect.objectContaining({ action: "sell", currency: "EUR" }),
      );
      expect(messages).toHaveLength(2);
      expect(messages[1]).toContain("已成交");
      expect(messages[1]).toContain("買入 EURUSD 1000 單位，成交價 1.1001");
      expect(messages[1]).toContain("訂單 1000");
      expect(messages.join("\n")).not.toContain(config.clientSecret);
    } finally {
      broker.close();
      store.close();
    }
  });
  test("lost response and restart reconcile by ID without replay, then close by position ID", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ctrader-fx-"));
    const path = join(dir, "lab.sqlite");
    let store = new FxLabStore(path);
    let time = now();
    const clock = () => time;
    const fixture = fakeBroker(clock);
    fixture.state.loseResponse = true;
    fixture.state.lookupAvailable = false;
    let broker = new PracticeAccount(fixture.client, store, clock);
    try {
      const snapshot = await broker.prepare();
      store.begin(history(), clock(), snapshot);
      const record = store.finish(
        "2026-06-25",
        { ...buy, currency: "JPY", notionalUsd: 1000 },
        clock(),
      )!;
      expect((await broker.execute(record, () => true)).status).toBe("pending");
      broker.close();
      store.close();
      store = new FxLabStore(path);
      broker = new PracticeAccount(fixture.client, store, clock);
      expect((await broker.reconcile())?.status).toBe("pending");
      await expect(broker.prepare()).rejects.toThrow("Unresolved");
      fixture.state.lookupAvailable = true;
      expect((await broker.reconcile())?.status).toBe("filled");
      expect(fixture.requests.filter((r) => r.type === 2106)).toHaveLength(1);
      time = new Date("2026-06-26T17:00:00Z");
      fixture.state.loseResponse = true;
      fixture.state.lookupAvailable = false;
      store.begin(history("2026-06-26"), clock(), await broker.prepare());
      const next = store.finish(
        "2026-06-26",
        { ...buy, action: "sell", currency: "JPY", notionalUsd: 1000 },
        clock(),
      )!;
      expect((await broker.execute(next, () => true)).status).toBe("pending");
      fixture.state.lookupAvailable = true;
      expect((await broker.reconcile())?.status).toBe("filled");
      expect(fixture.requests.filter((r) => r.type === 2111)).toHaveLength(1);
      expect(fixture.requests.filter((r) => r.type === 2106)).toHaveLength(1);
      expect(
        fixture.requests.find((r) => r.type === 2111)?.payload,
      ).toMatchObject({ positionId: 11000, volume: 100_000 });
      expect(store.brokerRecord("2026-06-26")?.snapshot?.units.JPY).toBe(0);
    } finally {
      broker.close();
      store.close();
      rmSync(dir, { recursive: true });
    }
  });
  test("preflight refuses live grant, stale quotes, foreign balance, cashflow, manual positions, and pending orders", async () => {
    const store = new FxLabStore(":memory:");
    let time = now();
    const clock = () => time;
    const fixture = fakeBroker(clock);
    let broker = new PracticeAccount(fixture.client, store, clock);
    try {
      fixture.state.isLive = true;
      await expect(broker.prepare()).rejects.toThrow("demo account");
      expect(fixture.requests.some((r) => r.type === 2102)).toBe(false);
      fixture.state.isLive = false;
      fixture.state.usd = false;
      await expect(broker.prepare()).rejects.toThrow("USD demo");
      fixture.state.usd = true;
      fixture.state.stale = true;
      await expect(broker.prepare()).rejects.toThrow("Stale");
      fixture.state.stale = false;
      fixture.state.pendingOrders = true;
      await expect(broker.prepare()).rejects.toThrow("pending");
      fixture.state.pendingOrders = false;
      fixture.state.balance = 10_000_000;
      await expect(broker.prepare()).rejects.toThrow("USD 10,000");
      fixture.state.balance = 1_000_000;
      const snapshot = await broker.prepare();
      store.begin(history(), clock(), snapshot);
      const record = store.finish("2026-06-25", buy, clock())!;
      expect((await broker.execute(record, () => false)).status).toBe(
        "skipped",
      );
      time = new Date("2026-06-26T17:00:00Z");
      fixture.state.cashFlow = true;
      await expect(broker.prepare()).rejects.toThrow("cash flow");
      fixture.state.cashFlow = false;
      fixture.addManualPosition();
      await expect(broker.prepare()).rejects.toThrow(
        "Unexpected cTrader position",
      );
      expect(fixture.orders).toHaveLength(0);
    } finally {
      broker.close();
      store.close();
    }
  });
  test("broker terminal rejection is recorded and unjournaled proposals cannot submit", async () => {
    const fixture = fakeBroker();
    const store = new FxLabStore(":memory:");
    const broker = new PracticeAccount(fixture.client, store, now);
    try {
      const snapshot = await broker.prepare();
      await expect(broker.execute(sample(buy), () => true)).rejects.toThrow(
        "No finalized",
      );
      fixture.state.reject = true;
      store.begin(history(), now(), snapshot);
      const record = store.finish("2026-06-25", buy, now())!;
      expect((await broker.execute(record, () => true)).status).toBe(
        "rejected",
      );
      expect(store.pendingBrokerRecord()).toBeUndefined();
      expect(fixture.orders).toHaveLength(1);
    } finally {
      broker.close();
      store.close();
    }
  });
  test("correlated pre-execution validation rejection resolves without replay; expired decisions do not submit", async () => {
    const store = new FxLabStore(":memory:");
    let time = now();
    const clock = () => time;
    const fixture = fakeBroker(clock);
    const broker = new PracticeAccount(fixture.client, store, clock);
    try {
      store.begin(history(), clock(), await broker.prepare());
      const expired = store.finish("2026-06-25", buy, clock())!;
      time = new Date("2026-06-25T17:06:00Z");
      expect((await broker.execute(expired, () => true)).reason).toContain(
        "已過期",
      );
      expect(fixture.requests.filter((r) => r.type === 2106)).toHaveLength(0);
      time = new Date("2026-06-26T17:00:00Z");
      store.begin(history("2026-06-26"), clock(), await broker.prepare());
      const record = store.finish("2026-06-26", buy, clock())!;
      fixture.state.validationReject = true;
      expect((await broker.execute(record, () => true)).status).toBe(
        "rejected",
      );
      expect(store.pendingBrokerRecord()).toBeUndefined();
      expect(fixture.orders).toHaveLength(0);
      expect(fixture.requests.filter((r) => r.type === 2106)).toHaveLength(1);
    } finally {
      broker.close();
      store.close();
    }
  });
  test("a journal bound to a different practice account cannot contact the new account", async () => {
    const store = new FxLabStore(":memory:");
    const fixture = fakeBroker();
    const broker = new PracticeAccount(fixture.client, store, now);
    try {
      store.bindBroker("another-broker-fingerprint");
      await expect(broker.prepare()).rejects.toThrow("bound account");
      expect(fixture.requests).toHaveLength(0);
    } finally {
      broker.close();
      store.close();
    }
  });
  test("legacy simulator journal remains untouched", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctrader-legacy-"));
    const path = join(dir, "lab.sqlite");
    const db = new Database(path);
    db.exec(
      "CREATE TABLE journal (date TEXT PRIMARY KEY, record TEXT NOT NULL); INSERT INTO journal VALUES ('2026-06-25', '{}');",
    );
    db.close();
    const store = new FxLabStore(path);
    try {
      expect(store.latest()).toBeUndefined();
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

test("rotating cTrader OAuth credentials are kept in a private token file separate from the journal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctrader-auth-"));
  const path = join(dir, "tokens.json");
  let current = now().getTime(),
    calls = 0;
  const tokens = ["rotated-one", "rotated-two"];
  const provider = new CTraderTokenProvider(
    { ...config, tokenFile: path },
    (async (input: URL, init: RequestInit) => {
      expect(input.origin + input.pathname).toBe(
        "https://openapi.ctrader.com/apps/token",
      );
      expect(input.searchParams.get("refresh_token")).toBe(
        calls ? tokens[calls - 1] : config.refreshToken!,
      );
      expect(init.redirect).toBe("error");
      return Response.json({
        accessToken: "access-" + calls,
        refreshToken: tokens[calls++],
        expiresIn: 3600,
        errorCode: null,
      });
    }) as unknown as typeof fetch,
    () => current,
  );
  try {
    expect(await provider.accessToken()).toBe("access-0");
    expect(await provider.accessToken()).toBe("access-0");
    expect(calls).toBe(1);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8")).refreshToken).toBe(
      "rotated-one",
    );
    current += 3600_000;
    expect(await provider.accessToken()).toBe("access-1");
    expect(calls).toBe(2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("demo transport correlates replies and collects timestamped bid and ask updates", async () => {
  class FakeSocket extends EventTarget {
    url = DEMO_SOCKET_URL;
    readyState: number = WebSocket.CONNECTING;
    binaryType = "";
    sent: WirePayload[] = [];
    send(text: string) {
      this.sent.push(JSON.parse(text));
    }
    close() {
      this.readyState = WebSocket.CLOSED;
      this.dispatchEvent(new Event("close"));
    }
    emit(payload: WirePayload) {
      this.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify(payload) }),
      );
    }
  }
  const socket = new FakeSocket();
  const wire = await CTraderDemoWire.connect(accountId, (url) => {
    expect(url).toBe(DEMO_SOCKET_URL);
    queueMicrotask(() => {
      socket.readyState = WebSocket.OPEN;
      socket.dispatchEvent(new Event("open"));
    });
    return socket as unknown as WebSocket;
  });
  try {
    const response = wire.request(
      2121,
      2122,
      { ctidTraderAccountId: accountId },
      "req",
    );
    socket.emit({
      clientMsgId: "other",
      payloadType: 2122,
      payload: { wrong: true },
    });
    socket.emit({
      clientMsgId: "req",
      payloadType: 2122,
      payload: { ctidTraderAccountId: accountId },
    });
    expect(await response).toEqual({ ctidTraderAccountId: accountId });
    const rejection = wire.request(
      2106,
      2126,
      { ctidTraderAccountId: accountId },
      "order",
    );
    socket.emit({
      clientMsgId: "order",
      payloadType: 2132,
      payload: {
        ctidTraderAccountId: accountId,
        errorCode: "TRADING_BAD_VOLUME",
      },
    });
    await expect(rejection).rejects.toBeInstanceOf(CTraderValidationRejection);
    const uncertain = wire.request(
      2106,
      2126,
      { ctidTraderAccountId: accountId },
      "unknown",
    );
    socket.emit({
      clientMsgId: "unknown",
      payloadType: 2132,
      payload: { ctidTraderAccountId: accountId, errorCode: "TIMEOUT_ERROR" },
    });
    await expect(uncertain).rejects.not.toBeInstanceOf(
      CTraderValidationRejection,
    );
    const quotes = wire.waitQuotes([101], now);
    const quote = {
      ctidTraderAccountId: accountId,
      symbolId: 101,
      timestamp: now().getTime(),
    };
    socket.emit({ payloadType: 2131, payload: { ...quote, bid: 110000 } });
    socket.emit({ payloadType: 2131, payload: { ...quote, ask: 110010 } });
    expect((await quotes).get(101)).toMatchObject({ bid: 1.1, ask: 1.1001 });
    const malformed = wire.request(2106, 2126, {}, "malformed");
    socket.emit({
      clientMsgId: "malformed",
      payloadType: 2126,
      payload: { ctidTraderAccountId: null },
    });
    await expect(Promise.race([malformed, Bun.sleep(50)])).rejects.toThrow(
      "disconnected",
    );
  } finally {
    wire.close();
  }
});
