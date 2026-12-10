import { FX_CURRENCIES, type FxCurrency } from "../../../contracts/fx-lab";

export const ECB_SOURCE =
  "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml";
export const ECB_REFERENCE =
  "https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html";
export const DAY_MS = 86_400_000;
export type FxPrices = Record<FxCurrency, number>; // USD per one unit of currency.
export type FxFixing = { date: string; prices: FxPrices };
export const currencyMap = (
  calculate: (currency: FxCurrency) => number,
): FxPrices =>
  Object.fromEntries(
    FX_CURRENCIES.map((currency) => [currency, calculate(currency)]),
  ) as FxPrices;

export function parseEcbHistory(xml: string): FxFixing[] {
  const rows: FxFixing[] = [];
  const dates = new Set<string>();
  if (
    !xml.includes("<gesmes:name>European Central Bank</gesmes:name>") ||
    xml.length > 250_000
  )
    throw new Error("Invalid ECB response.");
  for (const match of xml.matchAll(
    /<Cube\s+time=['"](\d{4}-\d{2}-\d{2})['"]\s*>([\s\S]*?)<\/Cube>/g,
  )) {
    const date = match[1]!;
    if (dates.has(date) || new Date(date).toISOString().slice(0, 10) !== date)
      throw new Error("Invalid or duplicate ECB fixing date.");
    dates.add(date);
    const rates = new Map<string, number>([["EUR", 1]]);
    for (const rate of match[2]!.matchAll(
      /<Cube\s+currency=['"]([A-Z]{3})['"]\s+rate=['"](\d+(?:\.\d+)?)['"]\s*\/\s*>/g,
    )) {
      if (rates.has(rate[1]!)) throw new Error("Duplicate ECB currency.");
      rates.set(rate[1]!, Number(rate[2]));
    }
    const usd = rates.get("USD");
    if (!usd || !Number.isFinite(usd)) throw new Error("Missing USD rate.");
    const prices = currencyMap(
      (currency) => usd / (rates.get(currency) ?? NaN),
    );
    if (
      Object.values(prices).some(
        (price) => !Number.isFinite(price) || price < 0.0001 || price > 10,
      )
    )
      throw new Error("Invalid or missing ECB cross rate.");
    rows.push({ date, prices });
  }
  if (rows.length < 21 || rows.length > 90)
    throw new Error("Insufficient or invalid ECB history.");
  return rows.sort((a, b) => b.date.localeCompare(a.date));
}

export function validateFreshFixing(fixing: FxFixing, now: Date) {
  if (
    FX_CURRENCIES.some((currency) => {
      const price = fixing.prices[currency];
      return !Number.isFinite(price) || price < 0.0001 || price > 10;
    })
  )
    throw new Error("Invalid or missing reference rate.");
  const today = Date.parse(now.toISOString().slice(0, 10));
  const age = today - Date.parse(fixing.date);
  if (!Number.isFinite(age) || age < 0 || age > 4 * DAY_MS)
    throw new Error("ECB reference rates are stale or future-dated.");
}

export async function fetchEcbHistory(): Promise<FxFixing[]> {
  const response = await fetch(ECB_SOURCE, {
    signal: AbortSignal.timeout(15_000),
    redirect: "error",
  });
  if (!response.ok || !response.body)
    throw new Error("ECB rate feed unavailable.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let xml = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 250_000) throw new Error("ECB response too large.");
      xml += decoder.decode(value, { stream: true });
    }
    return parseEcbHistory(xml + decoder.decode());
  } finally {
    await reader.cancel();
  }
}

export function researchRates(history: FxFixing[]) {
  const latest = history[0]!;
  const five = history[5]!;
  const twenty = history[20]!;
  const change = (old: FxFixing) =>
    currencyMap((currency) =>
      Number(
        ((latest.prices[currency] / old.prices[currency] - 1) * 100).toFixed(3),
      ),
    );
  return {
    fixing: latest,
    fiveDate: five.date,
    twentyDate: twenty.date,
    fiveChangePct: change(five),
    twentyChangePct: change(twenty),
    source: ECB_SOURCE,
  };
}
