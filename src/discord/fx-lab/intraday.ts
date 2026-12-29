import { FX_CURRENCIES } from "../../../contracts/fx-lab";
import { currencyMap, type FxPrices } from "./rates";
import type { FxJournal } from "./account";
import type { MacroEvent } from "./macro";

export const MINUTE = 60_000;
export type Mark = {
  account?: import("./broker-types").BrokerSnapshot;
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
  trigger: "hourly" | "move" | "scheduled" | "price" | "strategy";
  usdPerUnit?: FxPrices;
  previousPlan?: FxJournal["decision"]["nextReview"];
  reviewsRemainingToday?: number;
  change15Pct?: FxPrices;
  change60Pct?: FxPrices;
  events: MacroEvent[];
  reflectDay?: boolean;
  reflectWeek?: boolean;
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
export function reviewLimit(env = process.env) {
  const n = Number(env.MINISAGO_FX_LAB_REVIEWS_PER_DAY);
  return Number.isInteger(n) && n > 0 && n <= 1440 ? n : 28;
}
export function nextReviewAt(record: FxJournal) {
  const plan = record.decision.nextReview;
  if (plan)
    return (
      Date.parse(record.decidedAt ?? record.observedAt) + plan.minutes * MINUTE
    );
}
export function trigger(
  mark: Pick<Mark, "at" | "prices"> & { nav?: number },
  previous: FxJournal | undefined,
  extra: number,
  change15Pct?: FxPrices,
) {
  const iso = new Date(mark.at).toISOString();
  const last = previous ? Date.parse(previous.observedAt) : 0;
  const plan = previous?.decision.nextReview;
  if (previous) {
    if (mark.at <= Date.parse(previous.decidedAt ?? previous.observedAt))
      return;
    const base = previous.signals?.usdPerUnit;
    if (
      base &&
      plan?.watches.some(({ currency, usdPerUnit }) => {
        const start = base[currency],
          current = mark.prices[currency];
        return start < usdPerUnit
          ? current >= usdPerUnit
          : start > usdPerUnit && current <= usdPerUnit;
      })
    )
      return "price";
    const { reviewOnMovePct, reviewOnNavChangePct } = previous.strategy ?? {};
    const moved = (value: number, start: number, pct: number) =>
      start > 0 &&
      (value >= start * (1 + pct / 100) || value <= start * (1 - pct / 100));
    if (
      (reviewOnMovePct &&
        base &&
        FX_CURRENCIES.some((c) =>
          moved(mark.prices[c], base[c], reviewOnMovePct),
        )) ||
      (reviewOnNavChangePct &&
        mark.nav !== undefined &&
        moved(mark.nav, previous.account.nav, reviewOnNavChangePct))
    )
      return "strategy";
    if (plan)
      return mark.at >= nextReviewAt(previous)! ? "scheduled" : undefined;
  }
  // Bootstrap or recover when no model plan exists.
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
const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});
export function formatReview(period: "每日" | "每週", r: Review) {
  const delta = Number((r.endNav - r.startNav).toFixed(2));
  const end = new Date(Date.parse(r.until) - 1).toISOString().slice(0, 10);
  const dates = period === "每日" ? r.from : r.from + " 至 " + end;
  const opening =
    period === "每日" ? "來回顧一下昨天吧" : "一起看看上週的交易吧";
  const activity =
    r.decisions === 0
      ? "這段時間我沒有做新的決定"
      : r.holds === r.decisions && r.fills === 0
        ? `看了 ${r.decisions} 輪 我每次都選擇先等等 沒有成交`
        : `我做了 ${r.decisions} 次決定 其中 ${r.holds} 次選擇觀望 ${r.fills ? "有 " + r.fills + " 筆成交" : "沒有成交"}`;
  const change =
    delta === 0
      ? `模擬帳戶的淨值一開始和最後都是 ${dollars.format(r.endNav)}`
      : `模擬帳戶的淨值從 ${dollars.format(r.startNav)} ${delta > 0 ? "升" : "降"}到 ${dollars.format(r.endNav)} ${delta > 0 ? "多" : "少"}了 ${dollars.format(Math.abs(delta))}`;
  const dip =
    r.worstDrawdownPct === 0
      ? "這段時間沒有回撤"
      : `最低的時候 淨值比先前的高點低了 ${r.worstDrawdownPct.toFixed(2)}%`;
  return `${opening}\n${activity}\n${change}\n${dip}\n-# ${dates}（UTC）`;
}

export function formatRisk(mark: Mark, drawdownPaused: boolean) {
  const dip = drawdown(mark);
  const exposure = `現在的總曝險是 ${dollars.format(mark.gross)}`;
  return drawdownPaused
    ? `嗯…我先不加碼了\n淨值已經比高點低了 ${dip.toFixed(2)}% ${exposure}\n要動的話我會先考慮減碼`
    : `嗯…這樣的部位有點大了\n${exposure} 已經超過我設定的上限\n淨值離高點差 ${dip.toFixed(2)}% 我先不加碼 還可以減碼`;
}
