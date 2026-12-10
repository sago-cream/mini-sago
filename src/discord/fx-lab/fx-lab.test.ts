import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fxDecisionSchema, type FxDecision } from "../../../contracts/fx-lab";
import { hold, INITIAL_USD } from "./account";
import {
  currencyMap,
  DAY_MS,
  parseEcbHistory,
  researchRates,
  validateFreshFixing,
  type FxFixing,
} from "./rates";
import { FxLabStore } from "./store";
import { formatFxReport, runFxCycle } from "./job";
import type { BrokerRecord, BrokerSnapshot } from "./broker-types";
import type { FxJournal } from "./account";
import {
  FX_LAB_TOPIC,
  FxRelayQueue,
  canRelay,
  prepareFxLabSubscription,
  relayFxLabMessage,
  relayPayload,
  verifyPublicChannel,
} from "./channel";
import type { DiscordRequest } from "../api/request";

const days = (date: string, shift: number) =>
  new Date(Date.parse(date) + shift * DAY_MS).toISOString().slice(0, 10);
function history(date: string, eur = 1.1): FxFixing[] {
  return Array.from({ length: 25 }, (_, index) => ({
    date: days(date, -index),
    prices: { EUR: eur, GBP: 1.25, JPY: 0.007, CHF: 1.1 },
  }));
}
const observed = (date: string) => new Date(date + "T17:00:00Z");
const buy: FxDecision = {
  action: "buy",
  currency: "EUR",
  notionalUsd: 1000,
  rationale: "EUR was stronger across 5 and 20 observations.",
};

function demoSnapshot(): BrokerSnapshot {
  return {
    observedAt: observed("2026-06-25").toISOString(),
    nav: INITIAL_USD,
    balance: INITIAL_USD,
    unrealizedPl: 0,
    netBalanceChange: 0,
    openSwap: 0,
    openCommission: 0,
    minNotionalUsd: currencyMap(() => 1000),
    grossUsd: 0,
    peakNav: INITIAL_USD,
    units: currencyMap(() => 0),
  };
}
function mockBroker(store: FxLabStore, onExecute = () => {}) {
  return {
    prepare: async () => demoSnapshot(),
    reconcile: async () => undefined,
    execute: async (record: FxJournal): Promise<BrokerRecord> => {
      onExecute();
      const result: BrokerRecord = {
        date: record.research.fixing.date,
        status: "hold",
        reason: "Mock broker",
        observedAt: record.observedAt,
        snapshot: record.account,
      };
      store.claimBroker(result);
      return result;
    },
  };
}

describe("FX Lab reference data and account", () => {
  test("converts ECB EUR-based data to USD price per currency and computes dated returns", () => {
    const xml =
      "<gesmes:name>European Central Bank</gesmes:name>" +
      history("2026-06-25")
        .map(
          (row, i) =>
            `<Cube time='${row.date}'><Cube currency='USD' rate='${i === 0 ? "1.2" : "1.1"}'/><Cube currency='JPY' rate='150'/><Cube currency='GBP' rate='0.8'/><Cube currency='CHF' rate='0.9'/></Cube>`,
        )
        .join("");
    const data = parseEcbHistory(xml);
    expect(data[0]?.prices.EUR).toBe(1.2);
    expect(data[0]?.prices.JPY).toBeCloseTo(0.008, 8);
    expect(data[0]?.prices.GBP).toBeCloseTo(1.5);
    expect(researchRates(data).fiveChangePct.EUR).toBeCloseTo(9.091, 3);
    expect(() =>
      parseEcbHistory(xml.replace("currency='JPY'", "currency='BAD'")),
    ).toThrow();
    expect(() => parseEcbHistory(xml + xml)).toThrow();
    expect(() =>
      validateFreshFixing(data[0]!, observed("2026-07-01")),
    ).toThrow();
    expect(() =>
      validateFreshFixing(data[0]!, observed("2026-06-24")),
    ).toThrow();
  });

  test("journals broker snapshots, proposal sizes and reference benchmarks without local fills", () => {
    const store = new FxLabStore(":memory:");
    try {
      const first = store.begin(
        history("2026-06-25"),
        observed("2026-06-25"),
        demoSnapshot(),
      )!;
      expect(first.account.nav).toBe(INITIAL_USD);
      expect(first.benchmark).toBe(INITIAL_USD);
      store.finish(
        "2026-06-25",
        { ...buy, notionalUsd: 125 },
        observed("2026-06-25"),
      );
      expect(store.latest()?.decision.notionalUsd).toBe(125);
      expect(
        store.begin(
          history("2026-06-25"),
          observed("2026-06-25"),
          demoSnapshot(),
        ),
      ).toBeUndefined();
      const second = store.begin(
        history("2026-06-26", 1.2),
        observed("2026-06-26"),
        { ...demoSnapshot(), nav: 10001 },
      )!;
      expect(second.account.nav).toBe(10001);
      expect(second.benchmark).toBeGreaterThan(first.benchmark);
      expect(formatFxReport(second)).toContain("Benchmarks");
      for (const notionalUsd of [-1, 0, 2001, 1.5])
        expect(
          fxDecisionSchema.safeParse({ ...buy, notionalUsd }).success,
        ).toBe(false);
      expect(
        fxDecisionSchema.safeParse({ ...buy, action: "hold" }).success,
      ).toBe(false);
      expect(fxDecisionSchema.safeParse(hold("No trade")).success).toBe(true);
    } finally {
      store.close();
    }
  });

  test("persistent claim recovers interrupted research without submitting a broker order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fx-lab-test-"));
    const path = join(dir, "lab.sqlite");
    let store = new FxLabStore(path);
    try {
      store.begin(
        history("2026-06-25"),
        observed("2026-06-25"),
        demoSnapshot(),
      );
      store.close();
      store = new FxLabStore(path);
      let proposals = 0;
      const reports: string[] = [];
      const deps = {
        store,
        broker: mockBroker(store),
        destinations: () => [{ guildId: "g", channelId: "c" }],
        now: () => observed("2026-06-25"),
        fetchHistory: async () => history("2026-06-25"),
        propose: async () => {
          proposals++;
          return buy;
        },
        deliver: async (_d: unknown, msg: string) => {
          reports.push(msg);
        },
      };
      await runFxCycle(deps);
      await runFxCycle(deps);
      expect(proposals).toBe(0);
      expect(reports.length).toBe(2);
      expect(store.latest()?.pending).toBe(false);
      expect(store.latest()?.decision.action).toBe("hold");
      expect(store.brokerRecord("2026-06-25")?.status).toBe("skipped");
    } finally {
      store.close();
      rmSync(dir, { recursive: true });
    }
  });

  test("invalid proposals become HOLD; pre-send report validation is retried without a second model call", async () => {
    const store = new FxLabStore(":memory:");
    let available = false,
      proposals = 0,
      sends = 0;
    const deps = {
      store,
      broker: mockBroker(store),
      destinations: () => [{ guildId: "g", channelId: "c" }],
      now: () => observed("2026-06-25"),
      fetchHistory: async () => history("2026-06-25"),
      propose: async () => {
        proposals++;
        return { ...buy, currency: "BTC" } as unknown as FxDecision;
      },
      preflight: async () => {
        if (!available) throw new Error("no access");
      },
      deliver: async () => {
        sends++;
      },
    };
    try {
      await runFxCycle(deps);
      expect(store.latest()?.decision.action).toBe("hold");
      expect(sends).toBe(0);
      available = true;
      await runFxCycle(deps);
      expect(sends).toBe(2);
      expect(proposals).toBe(1);
    } finally {
      store.close();
    }
  });

  test("one global decision and execution, independent destinations, stale feed and disabled broker", async () => {
    const store = new FxLabStore(":memory:");
    const destinations = [
      { guildId: "g1", channelId: "c1" },
      { guildId: "g2", channelId: "c2" },
    ];
    let proposed = 0,
      fetched = 0,
      executed = 0;
    const delivered: string[] = [];
    const broker = mockBroker(store, () => {
      executed++;
    });
    const deps = {
      store,
      broker,
      destinations: () => destinations,
      now: () => observed("2026-06-25"),
      fetchHistory: async () => {
        fetched++;
        return history("2026-06-25");
      },
      propose: async () => {
        proposed++;
        return hold("Evidence mixed.");
      },
      deliver: async (d: (typeof destinations)[number], message: string) => {
        delivered.push(d.channelId + message);
        if (d.channelId === "c1") throw new Error("send failed");
      },
    };
    try {
      await runFxCycle({ ...deps, broker: undefined });
      expect(proposed).toBe(0);
      expect(fetched).toBe(0);
      await runFxCycle(deps);
      await runFxCycle(deps);
      expect(proposed).toBe(1);
      expect(executed).toBe(1);
      expect(delivered).toHaveLength(6);
      await runFxCycle({ ...deps, now: () => observed("2026-06-28") });
      expect(proposed).toBe(1);
      expect(delivered).toHaveLength(8);
      expect(store.latest()?.research.fixing.date).toBe("2026-06-25");
      destinations.splice(0);
      await runFxCycle(deps);
      expect(fetched).toBe(3);
    } finally {
      store.close();
    }
  });
});

describe("FX Lab Discord relay", () => {
  const source = {
    guildId: "111111111111111111",
    channelId: "222222222222222222",
  };
  const target = {
    guildId: "333333333333333333",
    channelId: "444444444444444444",
  };
  const other = {
    guildId: "555555555555555555",
    channelId: "666666666666666666",
  };
  const bot = "777777777777777777";
  const now = Date.parse("2026-06-25T17:00:00Z");
  const message = {
    id: "888888888888888888",
    guild_id: source.guildId,
    channel_id: source.channelId,
    timestamp: new Date(now).toISOString(),
    author: { id: "999999999999999999", username: "Example", avatar: "abc" },
    member: { nick: "Local name" },
    content: "@everyone <@123456789012345678> Hello",
    attachments: [{ url: "https://example.com/private.png" }],
  };
  test("ignores bots, webhooks, DMs, stale and forwarded messages; mirrors only text and origin", () => {
    expect(canRelay(message, now)).toBe(true);
    expect(
      canRelay({ ...message, author: { ...message.author, bot: true } }, now),
    ).toBe(false);
    expect(canRelay({ ...message, webhook_id: "hook" }, now)).toBe(false);
    expect(canRelay({ ...message, guild_id: undefined }, now)).toBe(false);
    expect(canRelay(message, now + 600_000)).toBe(false);
    expect(canRelay({ ...message, message_snapshots: [{}] }, now)).toBe(false);
    const payload = relayPayload(message, "Origin");
    expect(payload.username).toBe("Local name • FX relay");
    expect(payload.avatar_url).toContain(message.author.id);
    expect(payload.content).toContain(source.guildId);
    expect(payload.content).not.toContain("@everyone");
    expect(payload.content).not.toContain("<@");
    expect(payload.content).not.toContain("private.png");
    expect(payload.allowed_mentions.parse).toEqual([]);
    expect(payload.flags).toBe(4);
    expect(
      relayPayload({ ...message, content: "a".repeat(3000) }, "Origin").content
        .length,
    ).toBe(2000);
  });

  test("bounds queued work and preserves ordering within each source", async () => {
    const queue = new FxRelayQueue(2, 3);
    const order: string[] = [];
    let release!: () => void;
    let done!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    expect(
      queue.enqueue("source", async () => {
        order.push("first");
        await blocked;
      }),
    ).toBe(true);
    expect(
      queue.enqueue("source", async () => {
        order.push("second");
        done();
      }),
    ).toBe(true);
    expect(
      queue.enqueue("other", async () => {
        order.push("other");
      }),
    ).toBe(true);
    expect(queue.enqueue("third", async () => {})).toBe(false);
    await Promise.resolve();
    expect(order).toEqual(["first", "other"]);
    release();
    await finished;
    expect(order).toEqual(["first", "other", "second"]);
  });

  test("requires topic, text channel and unrestricted @everyone access", async () => {
    let topic = FX_LAB_TOPIC;
    let deny = "0";
    const request = (async (path: string) =>
      path.includes("/roles")
        ? [{ id: target.guildId, permissions: "1024" }]
        : {
            id: target.channelId,
            guild_id: target.guildId,
            type: 0,
            topic,
            permission_overwrites: [
              { id: target.guildId, type: 0, deny, allow: "0" },
            ],
          }) as DiscordRequest;
    await verifyPublicChannel(request, target);
    topic = "";
    await expect(verifyPublicChannel(request, target)).rejects.toThrow("topic");
    topic = FX_LAB_TOPIC;
    deny = "1024";
    await expect(verifyPublicChannel(request, target)).rejects.toThrow(
      "restricted",
    );
  });

  test("requires explicit owner acknowledgement and posts notice only for a new eligible room", async () => {
    let notices = 0;
    let requests = 0;
    const request = (async (
      path: string,
      options?: Parameters<DiscordRequest>[1],
    ) => {
      requests++;
      if (path.endsWith("/messages")) {
        notices++;
        expect(options?.body).toMatchObject({
          allowed_mentions: { parse: [] },
        });
        return {};
      }
      return path.endsWith("/roles")
        ? [{ id: target.guildId, permissions: "1024" }]
        : {
            id: target.channelId,
            guild_id: target.guildId,
            type: 0,
            topic: FX_LAB_TOPIC,
            permission_overwrites: [],
          };
    }) as DiscordRequest;
    await expect(
      prepareFxLabSubscription(request, target, [], false),
    ).rejects.toThrow("acknowledgement");
    expect(requests).toBe(0);
    await prepareFxLabSubscription(request, target, [], true);
    expect(notices).toBe(1);
    await prepareFxLabSubscription(request, target, [target], true);
    expect(notices).toBe(1);
    await expect(
      prepareFxLabSubscription(
        request,
        target,
        [{ ...target, channelId: "different" }],
        true,
      ),
    ).rejects.toThrow("Unsubscribe");
  });

  test("delivers only to registered public peers using bot-owned webhook, dedupes and tolerates failure", async () => {
    const store = new FxLabStore(":memory:");
    const destinations = [source, target, other];
    const sends: string[] = [];
    const request = (async (
      path: string,
      options?: Parameters<DiscordRequest>[1],
    ) => {
      if (path.startsWith("/webhooks/")) {
        expect(options?.authenticated).toBe(false);
        sends.push(path);
        if (path.includes(other.channelId)) throw new Error("send failed");
        return {};
      }
      const destination = destinations.find(
        (d) => path.includes(d.channelId) || path.includes(d.guildId),
      )!;
      if (path.endsWith("/roles"))
        return [{ id: destination.guildId, permissions: "1024" }];
      if (path.endsWith("/webhooks"))
        return [
          {
            type: 1,
            channel_id: destination.channelId,
            name: "MiniSago FX Lab relay",
            id: "wrong",
            token: "bad",
            user: { id: "wrong" },
          },
          {
            type: 1,
            channel_id: destination.channelId,
            name: "MiniSago FX Lab relay",
            id: destination.channelId,
            token: "test",
            user: { id: bot },
          },
        ];
      if (path.startsWith("/guilds/"))
        return { id: destination.guildId, name: "Origin" };
      return {
        id: destination.channelId,
        guild_id: destination.guildId,
        type: 0,
        topic: FX_LAB_TOPIC,
        permission_overwrites: [],
      };
    }) as DiscordRequest;
    const deps = {
      enabled: () => true,
      destinations: () => destinations,
      store: () => store,
      now: () => now,
    };
    try {
      await relayFxLabMessage(message, request, bot, deps);
      await relayFxLabMessage(message, request, bot, deps);
      await relayFxLabMessage(
        { ...message, webhook_id: "echo" },
        request,
        bot,
        deps,
      );
      await relayFxLabMessage(
        { ...message, channel_id: "unregistered" },
        request,
        bot,
        deps,
      );
      expect(sends).toEqual([
        `/webhooks/${target.channelId}/test?wait=true`,
        `/webhooks/${other.channelId}/test?wait=true`,
      ]);
    } finally {
      store.close();
    }
  });
});
