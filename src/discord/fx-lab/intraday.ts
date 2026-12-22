import { FX_CURRENCIES } from "../../../contracts/fx-lab";
import { currencyMap, type FxPrices } from "./rates";
import type { FxJournal } from "./account";
import type { MacroEvent } from "./macro";

export const MINUTE = 60_000;
export type Mark = {
  at: number;
  prices: FxPrices;
  nav: number;
  gross: number;
  peak: number;
};
export type Review = {
  from: string;
  until: string;
  startNav: number;
  endNav: number;
  fills: number;
  holds: number;
  decisions: number;
  worstDrawdownPct: number;
};
export type Signals = {
  key: string;
  trigger: "hourly" | "move";
  change15Pct?: FxPrices;
  change60Pct?: FxPrices;
  events: MacroEvent[];
  previousDay?: Review;
  previousWeek?: Review;
};
export const cycleKey = (record: FxJournal) =>
  record.signals?.key ?? record.research.fixing.date;
export const drawdown = (mark: Mark) => 100 * (1 - mark.nav / mark.peak);
export function changes(mark: Mark, old: Mark | undefined, minutes: number) {
  if (!old || Math.abs(mark.at - old.at - minutes * MINUTE) > 2 * MINUTE)
    return;
  return currencyMap((c) =>
    Number(((mark.prices[c] / old.prices[c] - 1) * 100).toFixed(4)),
  );
}
export function trigger(
  mark: Mark,
  previous: FxJournal | undefined,
  extra: number,
  change15Pct?: FxPrices,
) {
  const iso = new Date(mark.at).toISOString();
  const last = previous ? Date.parse(previous.observedAt) : 0;
  if (mark.at - last < 15 * MINUTE) return;
  if (!previous || previous.observedAt.slice(0, 13) < iso.slice(0, 13))
    return "hourly";
  if (
    extra < 4 &&
    change15Pct &&
    FX_CURRENCIES.some((c) => Math.abs(change15Pct[c]) >= 0.35)
  )
    return "move";
}
export function formatReview(label: string, r: Review) {
  const delta = r.endNav - r.startNav;
  const reflection = !r.fills
    ? "本期未成交，下一輪會檢視訊號強度和最小交易量。"
    : delta <= 0
      ? "下一輪會重新檢視交易頻率與成本。"
      : "下一輪會檢視扣除成本後的表現能否延續。";
  return [
    `**FX Lab · ${label}回顧｜${r.from} 至 ${r.until}（UTC，不含結束日）**`,
    `觀測淨值 $${r.startNav.toFixed(2)} → $${r.endNav.toFixed(2)}（${delta >= 0 ? "+" : ""}${delta.toFixed(2)} 美元）｜最大回撤 ${r.worstDrawdownPct.toFixed(2)}%`,
    `${r.decisions} 次決策、${r.holds} 次觀望、${r.fills} 筆成交。${reflection}`,
  ].join("\n");
}
