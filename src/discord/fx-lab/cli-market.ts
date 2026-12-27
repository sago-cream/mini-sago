import { z } from "zod";
import { FX_CURRENCIES } from "../../../contracts/fx-lab";
import { INITIAL_USD } from "./account";
import { currencyMap } from "./rates";
import {
  FX_PAIRS,
  isFreshQuote,
  usdPerBase,
  type DemoMarketState,
} from "./ctrader-demo";
import { fingerprint, type CliCommand, type CliIdentity } from "./cli-session";
import type { BrokerSnapshot } from "./broker-types";

const positive = z.number().positive().finite();
const integer = positive.int().safe();
const accountSchema = z.object({
  isCurrent: z.literal(true),
  connectionState: z.literal("Authenticated"),
  brokerName: z.literal("Spotware"),
  depositAsset: z.literal("USD"),
  traderId: integer,
  leverage: z.literal(1),
  balance: positive,
  equity: positive,
  netProfit: z.number().finite(),
});
const symbolSchema = z.object({
  name: z.string(),
  assetClass: z.literal("Forex"),
  digits: integer.max(8),
  minVolume: integer,
  maxVolume: integer,
  volumeStep: integer,
  pipSize: positive,
});
export class MarketClosedError extends Error {
  constructor() {
    super("FX market closed");
  }
}
const closedPrice = z.object({
  symbolName: z.string(),
  marketStatus: z.literal("closed"),
});
const priceSchema = z.object({
  symbolName: z.string(),
  marketStatus: z.literal("open"),
  bid: positive,
  ask: positive,
  lastQuoteTime: z.iso.datetime({ offset: true }),
});
export const positionSchema = z.object({
  id: integer,
  symbolName: z.string(),
  volume: integer,
  tradeSide: z.string(),
  openTime: z.iso.datetime({ offset: true }),
  entryPrice: positive.optional(),
  label: z
    .literal("")
    .or(z.string().regex(/^fxlab-[a-f0-9]{12}-\d{4}-\d{2}-\d{2}(?:T\d{4})?$/)),
  commission: z.number(),
  swap: z.number(),
  stopLoss: z.null(),
  takeProfit: z.null(),
});
export const positionsSchema = z.object({
  positions: z.array(positionSchema).max(10),
});
export async function readMarket(
  command: CliCommand,
  id: CliIdentity,
  previous?: BrokerSnapshot,
  now = () => new Date(),
  ownsUnlabelled: (p: z.infer<typeof positionSchema>) => boolean = () => false,
): Promise<DemoMarketState> {
  const market = {} as DemoMarketState["market"];
  for (const [index, c] of FX_CURRENCIES.entries()) {
    const name = FX_PAIRS[c].instrument;
    const terms = symbolSchema.parse(await command("symbol " + name));
    if (
      terms.name !== name ||
      terms.minVolume % terms.volumeStep ||
      terms.maxVolume < terms.minVolume ||
      terms.pipSize !== (c === "JPY" ? 0.01 : 0.0001)
    )
      throw Error("Invalid CLI symbol");
    const quote = await command("price " + name);
    if (closedPrice.safeParse(quote).data?.symbolName === name)
      throw new MarketClosedError();
    const price = priceSchema.parse(quote);
    const time = Date.parse(price.lastQuoteTime);
    if (price.symbolName !== name) throw Error("Invalid CLI symbol");
    market[c] = {
      id: index + 1,
      digits: terms.digits,
      minVolume: terms.minVolume * 100,
      maxVolume: terms.maxVolume * 100,
      stepVolume: terms.volumeStep * 100,
      bid: price.bid,
      ask: price.ask,
      bidTime: time,
      askTime: time,
    };
  }
  z.object({ orders: z.array(z.unknown()).length(0) }).parse(
    await command("orders"),
  );
  const rows = positionsSchema.parse(await command("positions")).positions;
  const units = currencyMap(() => 0);
  let openCommission = 0,
    openSwap = 0;
  const positions = rows.map((p) => {
    const currency = FX_CURRENCIES.find(
      (c) => FX_PAIRS[c].instrument === p.symbolName,
    );
    if (
      !(p.label
        ? p.label.startsWith("fxlab-" + fingerprint(id).slice(0, 12) + "-")
        : ownsUnlabelled(p)) ||
      !currency ||
      p.tradeSide.toLowerCase() !==
        (FX_PAIRS[currency].direction === 1 ? "buy" : "sell") ||
      units[currency] !== 0
    )
      throw Error("Unexpected CLI exposure");
    units[currency] = p.volume;
    openCommission += p.commission;
    openSwap += p.swap;
    return {
      currency,
      id: p.id,
      volume: p.volume * 100,
      openTime: Date.parse(p.openTime),
      entryPrice: p.entryPrice,
      commission: p.commission,
      swap: p.swap,
    };
  });
  const a = accountSchema.parse(await command("account"));
  const observed = now();
  if (
    a.traderId !== id.traderId ||
    Math.abs(a.equity - a.balance - a.netProfit) > 0.011 ||
    FX_CURRENCIES.some((c) => !isFreshQuote(market[c], observed))
  )
    throw Error("Account or pricing unavailable");
  return {
    wholePositionsOnly: true,
    positions,
    market,
    snapshot: {
      units,
      observedAt: observed.toISOString(),
      nav: a.equity,
      balance: a.balance,
      unrealizedPl: a.netProfit,
      netBalanceChange: a.balance - INITIAL_USD,
      openSwap,
      openCommission,
      peakNav: Math.max(previous?.peakNav ?? INITIAL_USD, a.equity),
      grossUsd: FX_CURRENCIES.reduce(
        (sum, c) => sum + units[c] * usdPerBase(c, market),
        0,
      ),
      minNotionalUsd: currencyMap(
        (c) => (market[c].minVolume / 100) * usdPerBase(c, market),
      ),
    },
  };
}
