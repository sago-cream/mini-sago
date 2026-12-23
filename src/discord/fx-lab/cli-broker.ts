import { CTraderValidationRejection } from "./ctrader-transport";
import { z } from "zod";
import { FX_CURRENCIES, MAX_FX_TRADE_USD } from "../../../contracts/fx-lab";
import type {
  BrokerIntent,
  BrokerRecord,
  BrokerSnapshot,
} from "./broker-types";
import {
  FX_PAIRS,
  isFreshQuote,
  usdPerBase,
  type DemoMarketState,
} from "./ctrader-demo";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type positionSchema, positionsSchema, readMarket } from "./cli-market";
import {
  fingerprint,
  session,
  type CliIdentity,
  type CliCommand,
} from "./cli-session";

const integer = z.number().int().safe().positive();
const amount = z.number().finite();
const units = z.record(z.enum(FX_CURRENCIES), amount.nonnegative());
const intentSchema = z.object({
  clientId: z
    .string()
    .regex(/^fxlab-[a-f0-9]{12}-\d{4}-\d{2}-\d{2}(?:T\d{4})?$/),
  currency: z.enum(FX_CURRENCIES),
  side: z.union([z.literal(1), z.literal(2)]),
  instrument: z.string(),
  symbolId: integer,
  volume: integer,
  positionId: integer.optional(),
  baseSlippagePrice: amount.positive(),
  slippageInPoints: integer,
  requestedUsd: integer.max(MAX_FX_TRADE_USD),
  estimatedNotionalUsd: amount.positive(),
  expectedUnits: units,
  submittedAt: z.iso.datetime({ offset: true }),
});
export const cliRequest = z.discriminatedUnion("op", [
  z.object({ op: z.literal("snapshot") }),
  z.object({
    op: z.literal("submit"),
    intent: intentSchema,
    peak: amount.positive(),
    balance: amount.positive(),
  }),
  z.object({ op: z.literal("lookup"), intent: intentSchema }),
]);
export type CliRequest = z.infer<typeof cliRequest>;
export function checkedOrder(
  intent: BrokerIntent,
  state: DemoMarketState,
  peak: number,
  balance: number,
  now: Date,
) {
  const { currency: c, positionId, side, volume, expectedUnits } = intent;
  const pair = FX_PAIRS[c],
    quote = state.market[c],
    account = state.snapshot;
  const opening = positionId === undefined;
  const qty = volume / 100;
  const drift = now.getTime() - Date.parse(intent.submittedAt);
  const capital = Math.min(account.nav, account.balance, 10000) * 0.99;
  const value = qty * usdPerBase(c, state.market);
  const price = side === 1 ? quote.ask : quote.bid;
  if (
    drift < 0 ||
    drift > 60000 ||
    !Number.isFinite(drift) ||
    !isFreshQuote(quote, now) ||
    account.balance !== balance ||
    intent.instrument !== pair.instrument ||
    side !== (pair.direction === (opening ? 1 : -1) ? 1 : 2) ||
    !Number.isSafeInteger(qty) ||
    qty <= 0 ||
    volume < quote.minVolume ||
    volume > quote.maxVolume ||
    volume % quote.stepVolume ||
    value > intent.requestedUsd ||
    value > MAX_FX_TRADE_USD ||
    FX_CURRENCIES.some(
      (k) =>
        account.units[k] + (k === c ? qty * (opening ? 1 : -1) : 0) !==
        expectedUnits[k],
    )
  )
    throw Error("CLI order inputs changed");
  if (!opening) {
    const position = state.positions.find(
      (p) => p.id === positionId && p.currency === c,
    );
    if (!position || position.volume !== volume)
      throw Error("CLI only closes a whole owned position");
    return "position close " + positionId + " yes";
  }
  if (
    account.units[c] ||
    account.nav < peak * 0.9 ||
    value > capital * 0.2 ||
    account.grossUsd + value > capital * 0.5 ||
    Math.abs(price - intent.baseSlippagePrice) >
      intent.baseSlippagePrice * 0.0005
  )
    throw Error("CLI risk limit");
  return (
    "order place-market " +
    pair.instrument +
    " " +
    (side === 1 ? "buy" : "sell") +
    " " +
    qty +
    " yes"
  );
}

const orderSchema = z.object({
  orderType: z.string().optional(),
  id: integer,
  symbolName: z.string(),
  tradeSide: z.string(),
  status: z.string(),
  volume: amount,
  executedVolume: amount,
  executionPrice: amount.nullable(),
  positionId: integer.nullable(),
  lastUpdateTime: z.iso.datetime({ offset: true }),
  label: z.string().nullable(),
});
type Resolution = {
  id: number;
  status: "filled" | "rejected" | "cancelled";
  fill?: BrokerRecord["fill"];
};
export async function lookup(
  command: CliCommand,
  intent: BrokerIntent,
  remember?: (position: Position, orderId: number) => void,
): Promise<Resolution | null> {
  const { orders } = z
    .object({ orders: z.array(z.unknown()) })
    .parse(await command("orders-history 100"));
  const opening = intent.positionId === undefined;
  const matches = orders
    .map((o) => orderSchema.safeParse(o))
    .flatMap((o) => (o.success ? [o.data] : []))
    .filter((o) => {
      const age = Date.parse(o.lastUpdateTime) - Date.parse(intent.submittedAt);
      return (
        age >= -5000 &&
        age <= 120000 &&
        o.symbolName === intent.instrument &&
        o.volume * 100 === intent.volume &&
        o.tradeSide.toLowerCase() === (intent.side === 1 ? "buy" : "sell") &&
        (opening
          ? o.label === intent.clientId ||
            (remember && o.label === "" && o.orderType === "Market")
          : o.positionId === intent.positionId)
      );
    });
  if (matches.length !== 1) return null;
  const order = matches[0]!,
    id = order.id;
  if (
    (!opening || order.label === intent.clientId) &&
    !order.executedVolume &&
    /^(rejected|cancelled|expired)$/i.test(order.status)
  )
    return {
      id,
      status:
        order.status.toLowerCase() === "rejected" ? "rejected" : "cancelled",
    };
  if (
    !/^filled$/i.test(order.status) ||
    order.executedVolume * 100 !== intent.volume ||
    !order.executionPrice ||
    order.executionPrice <= 0 ||
    !order.positionId
  )
    return null;
  const dealIds: string[] = [];
  let commission = 0,
    swap = 0,
    grossProfit = 0;
  if (opening) {
    const p = positionsSchema
      .parse(await command("positions"))
      .positions.find(
        (p) =>
          p.id === order.positionId &&
          p.label === order.label &&
          p.tradeSide === order.tradeSide &&
          p.symbolName === intent.instrument &&
          p.volume * 100 === intent.volume,
      );
    if (!p) return null;
    if (order.label === "") {
      if (
        !remember ||
        p.entryPrice !== order.executionPrice ||
        Date.parse(p.openTime) !== Date.parse(order.lastUpdateTime)
      )
        return null;
      remember(p, id);
    }
    commission = p.commission;
  } else {
    const rows = z
      .object({
        deals: z.array(
          z.object({
            dealId: integer.optional(),
            orderId: integer,
            symbolName: z.string().optional(),
            executionPrice: amount.optional(),
            netProfit: amount.optional(),
            positionId: integer,
            volume: amount.optional(),
            filledVolume: amount.optional(),
            grossProfit: amount,
            commission: amount,
            swap: amount,
          }),
        ),
      })
      .parse(await command("deals 100"))
      .deals.filter(
        (d) => d.orderId === id && d.positionId === intent.positionId,
      );
    if (
      rows.length !== 1 ||
      (rows[0]!.filledVolume ?? rows[0]!.volume ?? 0) * 100 !== intent.volume
    )
      return null;
    const deal = rows[0]!;
    ({ commission, swap, grossProfit } = deal);
    if (
      (deal.symbolName !== undefined &&
        deal.symbolName !== intent.instrument) ||
      (deal.executionPrice !== undefined &&
        deal.executionPrice !== order.executionPrice) ||
      (deal.netProfit !== undefined &&
        Math.abs(deal.netProfit - grossProfit - swap - commission) > 0.011)
    )
      return null;
    if (deal.dealId) dealIds.push(String(deal.dealId));
  }
  return {
    id,
    status: "filled",
    fill: {
      time: order.lastUpdateTime,
      volume: intent.volume,
      vwap: order.executionPrice,
      usdNotional:
        order.executedVolume *
        (FX_PAIRS[intent.currency].direction === 1 ? order.executionPrice : 1),
      commission,
      grossProfit,
      swap,
      dealIds,
      commissionScope: opening ? "open-position" : "round-trip",
    },
  };
}

type Position = z.infer<typeof positionSchema>;

// Interactive cTrader can drop launch labels. Persist proof only for a unique
// full fill matched to the journal intent. Mutable P&L fields are excluded.
export function receiptPath(directory: string, id: CliIdentity, p: Position) {
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        fingerprint(id),
        p.id,
        p.openTime,
        p.entryPrice,
        p.symbolName,
        p.tradeSide,
        p.volume,
      ]),
    )
    .digest("hex");
  return join(directory, "fill-" + key);
}

export async function operate(id: CliIdentity, request: CliRequest) {
  const directory = dirname(process.env.MINISAGO_FX_LAB_CTRADER_SOCKET!);
  const market = (cmd: CliCommand) =>
    readMarket(cmd, id, undefined, undefined, (p) =>
      existsSync(receiptPath(directory, id, p)),
    );
  if (request.op === "snapshot") return session(id, market, undefined, true);
  const intent = request.intent;
  if (
    !intent.clientId.startsWith("fxlab-" + fingerprint(id).slice(0, 12) + "-")
  )
    throw Error("Wrong account");
  if (request.op === "lookup")
    return session(id, (cmd) =>
      lookup(cmd, intent, (p, orderId) => {
        writeFileSync(
          receiptPath(directory, id, p),
          JSON.stringify({ orderId, clientId: intent.clientId }),
          { mode: 0o600 },
        );
      }),
    );
  if (process.env.MINISAGO_FX_LAB_PRACTICE_ENABLED !== "true")
    return { submitted: false };
  // A failure before writing the trade command is a definitive non-send.
  // Once written, even a timeout must go through history reconciliation.
  let dispatched = false;
  try {
    return await session(
      id,
      async (cmd) => {
        const state = await market(cmd);
        let line: string;
        try {
          line = checkedOrder(
            intent,
            state,
            request.peak,
            request.balance,
            new Date(),
          );
        } catch {
          return { submitted: false };
        }
        dispatched = true;
        await cmd(line);
        return { submitted: true };
      },
      intent.positionId === undefined ? intent.clientId : undefined,
    );
  } catch (error) {
    if (dispatched) throw error;
    console.warn("FX Lab CLI submission aborted before dispatch");
    return { submitted: false };
  }
}

export class CliDemoClient {
  readonly fingerprint: string;
  private last?: BrokerSnapshot;
  private confirmed?: Resolution;
  private closing = false;
  constructor(
    id: CliIdentity,
    private readonly call: (request: CliRequest) => Promise<unknown>,
  ) {
    this.fingerprint = fingerprint(id);
  }
  close() {
    this.last = undefined;
  }
  async snapshot(previous: BrokerSnapshot | undefined, now: () => Date) {
    const state = (await this.call({ op: "snapshot" })) as DemoMarketState;
    const s = state.snapshot;
    if (!FX_CURRENCIES.every((c) => isFreshQuote(state.market[c], now())))
      throw Error("Stale CLI quotes");
    if (previous) {
      const delta = s.balance - previous.balance;
      const fill = this.confirmed?.fill;
      const expected =
        fill && this.closing
          ? fill.grossProfit + fill.swap + fill.commission
          : 0;
      if (Math.abs(delta - expected) > 0.011)
        throw Error("Unexpected demo balance change");
      s.peakNav = Math.max(s.nav, previous.peakNav);
    }
    this.confirmed = undefined;
    this.last = s;
    return state;
  }
  async submit(intent: BrokerIntent) {
    if (!this.last) throw Error("Missing broker snapshot");
    const { peakNav: peak, balance } = this.last;
    this.last = undefined;
    const result = z
      .object({ submitted: z.boolean() })
      .parse(await this.call({ op: "submit", intent, peak, balance }));
    if (!result.submitted) throw new CTraderValidationRejection();
  }
  async findOrder(intent: BrokerIntent, _now: Date) {
    this.closing = intent.positionId !== undefined;
    this.confirmed = (await this.call({ op: "lookup", intent })) as
      | Resolution
      | undefined;
    return this.confirmed ?? undefined;
  }
  async fill(_intent: BrokerIntent, id: number) {
    if (this.confirmed?.id !== id || !this.confirmed.fill)
      throw Error("Unconfirmed CLI order");
    return this.confirmed.fill;
  }
}
