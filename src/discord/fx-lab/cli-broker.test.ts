import { FxLabStore } from "./store";
import { expect, test } from "bun:test";
import { verifyDemo, fingerprint } from "./cli-session";
import { MarketClosedError, readMarket } from "./cli-market";
import {
  receiptPath,
  checkedOrder,
  cliRequest,
  lookup,
  CliDemoClient,
} from "./cli-broker";
import type { BrokerIntent } from "./broker-types";
const id = { login: 123, traderId: 456 };
const now = new Date("2026-12-22T12:00:00Z");
const time = now.toISOString();
const demo = {
  isCurrent: true,
  traderLogin: id.login,
  traderId: id.traderId,
  brokerName: "Spotware",
  environment: "demo",
  depositCurrency: "USD",
  leverage: 1,
  accountType: "Hedged",
  accountStatus: "Active",
  accessRights: "FullAccess",
  isLimitedRisk: false,
};
const intent: BrokerIntent = {
  clientId: "fxlab-" + fingerprint(id).slice(0, 12) + "-2026-12-22",
  currency: "EUR",
  instrument: "EURUSD",
  volume: 100000,
  requestedUsd: 1200,
  estimatedNotionalUsd: 1102,
  side: 1,
  symbolId: 1,
  baseSlippagePrice: 1.1,
  slippageInPoints: 100,
  expectedUnits: { EUR: 1000, GBP: 0, JPY: 0, CHF: 0 },
  submittedAt: time,
};
const position = {
  id: 11,
  symbolName: "EURUSD",
  volume: 1000,
  label: intent.clientId,
  tradeSide: "Buy",
  openTime: time,
  commission: -1,
  swap: 0,
  stopLoss: null,
  takeProfit: null,
};
const order = {
  ...position,
  id: 22,
  status: "Filled",
  executedVolume: 1000,
  executionPrice: 1.1,
  positionId: 11,
  lastUpdateTime: time,
};
function market(
  positions: unknown[] = [],
  observed = now,
  owns?: Parameters<typeof readMarket>[4],
  marketStatus = "open",
) {
  return readMarket(
    async (line) => {
      const [op, name] = line.split(" ");
      if (op === "symbol")
        return {
          name,
          digits: 5,
          minVolume: 1000,
          maxVolume: 100000,
          volumeStep: 1000,
          assetClass: "Forex",
          pipSize: name === "USDJPY" ? 0.01 : 0.0001,
        };
      if (op === "price")
        return {
          symbolName: name,
          lastQuoteTime: time,
          marketStatus,
          bid: 1.0999,
          ask: 1.1,
        };
      if (op === "orders") return { orders: [] };
      if (op === "positions") return { positions };
      if (op === "account")
        return {
          isCurrent: true,
          traderId: id.traderId,
          connectionState: "Authenticated",
          brokerName: "Spotware",
          depositAsset: "USD",
          leverage: 1,
          balance: 10000,
          equity: 10000,
          netProfit: 0,
        };
      throw Error("unexpected command");
    },
    id,
    undefined,
    () => observed,
    owns,
  );
}
test("CLI pins the selected unleveraged demo and refuses ambiguous identities", () => {
  verifyDemo({ accounts: [demo] }, id);
  for (const change of [
    { environment: "live" },
    { traderId: 99 },
    { leverage: 2 },
    { isCurrent: false },
    { brokerName: "other" },
  ])
    expect(() =>
      verifyDemo({ accounts: [{ ...demo, ...change }] }, id),
    ).toThrow();
  expect(() => verifyDemo({ accounts: [demo, demo] }, id)).toThrow();
});
test("only fresh quotes and labelled account positions are admitted", async () => {
  await expect(market([], new Date(+now + 61000))).rejects.toThrow();
  await expect(
    market([{ ...position, label: "fxlab-aaaaaaaaaaaa-2026-12-22" }]),
  ).rejects.toThrow();
  await expect(market([position, position])).rejects.toThrow();
});
test("check price, units, direction, drawdown and cash again before CLI execution", async () => {
  const state = await market();
  const check = (
    overrides: Partial<BrokerIntent> = {},
    peak = 10000,
    balance = 10000,
  ) => checkedOrder({ ...intent, ...overrides }, state, peak, balance, now);
  expect(check()).toBe("order place-market EURUSD buy 1000 yes");
  expect(() => check({}, 12000)).toThrow();
  expect(() => check({}, 10001, 9999)).toThrow();
  for (const change of [
    { side: 2 as const },
    { volume: 1 },
    { requestedUsd: 1000 },
    { baseSlippagePrice: 1.12 },
    { instrument: "EURUSD\nquit" },
  ])
    expect(() => check(change)).toThrow();
  expect(
    cliRequest.safeParse({
      op: "submit",
      intent: { ...intent, requestedUsd: 2001 },
      peak: 10000,
      balance: 10000,
    }).success,
  ).toBe(false);
});
test("only close a whole owned position and reconcile its cash movement", async () => {
  const state = await market([position]);
  const close = {
    ...intent,
    side: 2 as const,
    positionId: 11,
    expectedUnits: { ...intent.expectedUnits, EUR: 0 },
  };
  expect(checkedOrder(close, state, 10000, 10000, now)).toBe(
    "position close 11 yes",
  );
  expect(() =>
    checkedOrder({ ...close, positionId: 12 }, state, 10000, 10000, now),
  ).toThrow();
  const resolution = await lookup(
    async (line) =>
      line === "orders-history 100"
        ? { orders: [{ ...order, tradeSide: "Sell" }] }
        : {
            deals: [
              {
                orderId: 22,
                positionId: 11,
                filledVolume: 1000,
                grossProfit: 10,
                commission: -2,
                swap: -1,
              },
            ],
          },
    close,
  );
  expect(resolution?.status).toBe("filled");
  const flat = await market();
  flat.snapshot.balance = 10007;
  const client = new CliDemoClient(id, async (r) =>
    r.op === "lookup" ? resolution : flat,
  );
  await client.findOrder(close, now);
  await client.snapshot(state.snapshot, () => now);
  await expect(client.snapshot(state.snapshot, () => now)).rejects.toThrow(
    "balance",
  );
});
test("uncertain orders remain unresolved until uniquely and fully confirmed", async () => {
  for (const orders of [
    [],
    [order, order],
    [{ ...order, label: null }],
    [{ ...order, executedVolume: 500 }],
  ]) {
    expect(await lookup(async () => ({ orders }), intent)).toBeNull();
  }
  const result = await lookup(
    async (line) =>
      line === "positions" ? { positions: [position] } : { orders: [order] },
    intent,
  );
  expect(result?.fill?.commission).toBe(-1);
});

test("intraday labels and rolling order limits survive a UTC day boundary", async () => {
  const store = new FxLabStore(":memory:");
  try {
    const start = Date.parse("2026-12-22T23:00:00Z");
    const attempt = (minutes: number) => {
      const submittedAt = new Date(start + minutes * 60000).toISOString();
      const date = submittedAt.slice(0, 16);
      const orderIntent = {
        ...intent,
        submittedAt,
        clientId:
          "fxlab-" + fingerprint(id).slice(0, 12) + "-" + date.replace(":", ""),
      };
      const parsed = cliRequest.parse({
        op: "submit",
        intent: orderIntent,
        peak: 10000,
        balance: 10000,
      });
      expect(parsed.op).toBe("submit");
      const record = {
        date,
        observedAt: submittedAt,
        intent: orderIntent,
        reason: "test",
      };
      const ok = store.claimBroker({ ...record, status: "pending" });
      if (ok) store.resolveBroker({ ...record, status: "rejected" });
      return ok;
    };
    expect(attempt(0)).toBe(true);
    expect(attempt(29)).toBe(false);
    for (let i = 1; i < 6; i++) expect(attempt(i * 30)).toBe(true);
    expect(attempt(180)).toBe(false);
    expect(attempt(1440)).toBe(true);
    await market([{ ...position, label: intent.clientId + "T1200" }]);
  } finally {
    store.close();
  }
});

test("empty CLI labels require a unique market fill and matching position", async () => {
  const row = { ...order, label: "", orderType: "Market" };
  const opened = { ...position, label: "", entryPrice: row.executionPrice };
  const receipts: number[] = [];
  const resolve = (orders = [row], p = opened) =>
    lookup(
      async (line) => (line === "positions" ? { positions: [p] } : { orders }),
      intent,
      (_, orderId) => receipts.push(orderId),
    );
  await expect(market([opened])).rejects.toThrow();
  expect(await resolve([row, row])).toBeNull();
  expect(await resolve([row, { ...row, label: intent.clientId }])).toBeNull();
  expect(await resolve([{ ...row, executedVolume: 500 }])).toBeNull();
  expect(await resolve([{ ...row, orderType: "Limit" }])).toBeNull();
  expect(await resolve([row], { ...opened, entryPrice: 1.2 })).toBeNull();
  expect(
    await resolve([row], { ...opened, openTime: "2026-12-22T12:00:01Z" }),
  ).toBeNull();
  expect(await resolve([row], { ...opened, tradeSide: "Sell" })).toBeNull();
  expect(receipts).toEqual([]);
  expect((await resolve())?.status).toBe("filled");
  expect(receipts).toEqual([row.id]);
});

test("verified CLI receipts survive P&L changes but cannot authorize another position or account", async () => {
  const opened = {
    ...position,
    label: "",
    entryPrice: 1.1,
    stopLoss: null,
    takeProfit: null,
  };
  const key = receiptPath("/run/fx", id, opened);
  const owns: NonNullable<Parameters<typeof readMarket>[4]> = (p) =>
    receiptPath("/run/fx", id, p) === key;
  expect(
    (await market([{ ...opened, swap: -0.3 }], now, owns)).snapshot.units.EUR,
  ).toBe(1000);
  for (const change of [
    { id: 12 },
    { volume: 2000 },
    { entryPrice: 1.2 },
    { openTime: "2026-12-22T12:00:01Z" },
  ]) {
    await expect(
      market([{ ...opened, ...change }], now, owns),
    ).rejects.toThrow();
  }
  expect(receiptPath("/run/fx", { ...id, traderId: 99 }, opened)).not.toBe(key);
});

test("Spotware USDJPY closing receipt reports the original side and round-trip fees", async () => {
  const closing = {
    ...intent,
    currency: "JPY" as const,
    instrument: "USDJPY",
    side: 1 as const,
    positionId: 11,
  };
  const deal = {
    dealId: 33,
    orderId: 22,
    positionId: 11,
    symbolName: "USDJPY",
    side: "Sell",
    filledVolume: 1000,
    executionPrice: 161.722,
    entryPrice: 161.627,
    grossProfit: -0.59,
    commission: -0.1,
    swap: 0,
    netProfit: -0.69,
  };
  const resolve = (netProfit: number) =>
    lookup(
      async (line) =>
        line === "orders-history 100"
          ? {
              orders: [
                {
                  ...order,
                  symbolName: "USDJPY",
                  tradeSide: "Buy",
                  executionPrice: 161.722,
                  label: "",
                },
              ],
            }
          : { deals: [{ ...deal, netProfit }] },
      closing,
    );
  expect((await resolve(-0.69))?.fill).toMatchObject({
    dealIds: ["33"],
    grossProfit: -0.59,
    commission: -0.1,
    commissionScope: "round-trip",
  });
  expect(await resolve(-0.59)).toBeNull();
});

test("only explicit market closure is classified as closed", async () => {
  await expect(market([], now, undefined, "closed")).rejects.toBeInstanceOf(
    MarketClosedError,
  );
  await expect(market([], now, undefined, "unknown")).rejects.toHaveProperty(
    "name",
    "ZodError",
  );
});
