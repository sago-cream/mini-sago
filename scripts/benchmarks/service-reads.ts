import { ManagedServices } from "../../src/discord/managed-services";
import {
  ServiceSubscriptionStore,
  defaultServiceSubscriptions,
} from "../../src/discord/service-subscriptions";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
const dir = mkdtempSync(".services-bench-");
try {
  for (const n of [1, 1000, 10000]) {
    const data = defaultServiceSubscriptions({});
    const channelId = "123456789012345678";
    data.services.codex_resets = Array.from({ length: n }, (_, i) => ({
      guildId: channelId,
      channelId,
      userId: String(100000000000000000n + BigInt(i)),
    }));
    const path = dir + "/services.json";
    writeFileSync(path, JSON.stringify(data));
    const store = new ServiceSubscriptionStore(path, {});
    const api = new ManagedServices(store).handlers(async () => {
      throw Error("unexpected network");
    });
    const inputs: Parameters<typeof api.read>[0][] = [
      { include: ["status"] },
      { service: "gamer_forum" },
      { service: "codex_resets" },
    ];
    for (const input of inputs) {
      const times = [];
      for (let i = 0; i < 13; i++) {
        const start = performance.now();
        const json = JSON.stringify(api.read(input));
        if (i >= 2) times.push(performance.now() - start);
        if (!i)
          console.log(
            n,
            JSON.stringify(input),
            Buffer.byteLength(json),
            Bun.hash(json),
          );
      }
      times.sort((a, b) => a - b);
      console.log(times[5].toFixed(4));
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
