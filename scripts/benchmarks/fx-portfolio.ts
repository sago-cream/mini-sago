// Run with bun scripts/benchmarks/fx-portfolio.ts on each revision.
// Isolate mark history with an empty trade journal and no network calls.
import { FxLabStore } from "../../src/discord/fx-lab/store";
import { currencyMap } from "../../src/discord/fx-lab/rates";
for (const n of [1, 1440, 21600]) {
  const store = new FxLabStore(":memory:");
  for (let i = 0; i < n; i++) {
    const at = Date.UTC(2026, 0, 1) + i * 60000,
      nav = 10000 + i / 100;
    store.mark({
      at,
      nav,
      gross: 0,
      peak: nav,
      prices: currencyMap(() => 1),
      account: {
        observedAt: new Date(at).toISOString(),
        nav,
        balance: nav,
        unrealizedPl: 0,
        netBalanceChange: 0,
        openSwap: 0,
        openCommission: 0,
        minNotionalUsd: currencyMap(() => 1000),
        grossUsd: 0,
        peakNav: nav,
        units: currencyMap(() => 0),
      },
    });
  }
  const times = [];
  for (let i = 0; i < 35; i++) {
    const start = performance.now();
    const result = JSON.stringify(store.portfolio());
    if (i >= 5) times.push(performance.now() - start);
    if (!i)
      console.log({
        marks: n,
        bytes: Buffer.byteLength(result),
        hash: Bun.hash(result),
      });
  }
  times.sort((a, b) => a - b);
  console.log({ medianMs: (times[14] + times[15]) / 2, p95Ms: times[28] });
  store.close();
}
