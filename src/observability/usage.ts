import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import {
  FEATURE_DEFINITIONS,
  featureDefinition,
  type FeatureId,
} from "../discord/features";

const tools = new Map<string, string>();
for (const id of Object.keys(FEATURE_DEFINITIONS) as FeatureId[]) {
  const feature = featureDefinition(id);
  for (const tool of feature.capability?.tools ?? [])
    tools.set(tool, feature.registrationFeature ?? id);
}
const count = z.number().int().nonnegative().max(1e9);
const event = z.object({
  service: z.enum([
    "responses",
    "images",
    "tool",
    "web_search",
    "jev",
    "Discord",
    "Calendar",
    "Drive",
    "Mail",
    "Split",
    "Settle Up",
    "Trip planner",
    "Reader",
    "X",
  ]),
  model: z.string().max(120),
  tool: z.string().max(128).optional(),
  input: count.optional(),
  output: count.optional(),
  cached: count.optional(),
  write30m: count.optional(),
  write12h: count.optional(),
  imageInput: count.optional(),
  failed: z.boolean(),
  ms: count,
});
const rate = z.number().nonnegative();
const prices = z.record(z.string(), z.tuple([rate, rate, rate]));
function rates() {
  try {
    return prices.parse(JSON.parse(process.env.MINISAGO_API_PRICES ?? "{}"));
  } catch {
    return {} as z.infer<typeof prices>;
  }
}
const day = (now: number) =>
  new Date(now + 8 * 3600000).toISOString().slice(0, 10);
const allowance = z.coerce.number().positive().catch(100);
const reset = z.coerce.number().int().min(1).max(28).catch(21);
const DAY = 86400000;
export function creditCycle(
  now: number,
  resetDay = reset.parse(process.env.MINISAGO_CREDIT_RESET_DAY),
) {
  const local = new Date(now + 8 * 3600000);
  const month = local.getUTCMonth() - Number(local.getUTCDate() < resetDay);
  const boundary = (offset: number) =>
    Date.UTC(local.getUTCFullYear(), month + offset, resetDay) - 8 * 3600000;
  const start = boundary(0),
    end = boundary(1);
  return {
    from: day(start),
    resets: day(end),
    days: Math.floor((now - start) / DAY) + 1,
    start,
    end,
  };
}
// Standard rates per million tokens. https://developers.openai.com/api/docs/pricing
function estimate(e: z.infer<typeof event>, overrides: z.infer<typeof prices>) {
  if (e.service === "web_search") return e.failed ? null : 0.01;
  if (e.service !== "responses" && e.service !== "images") return null;
  const { input, output, cached = 0 } = e;
  if (input === undefined || output === undefined) return null;
  const long = input > 272000;
  let rates = Object.hasOwn(overrides, e.model)
    ? overrides[e.model]
    : undefined;
  if (!rates) {
    if (e.model === "gpt-6.3-astra")
      rates = long ? [16, 0.8, 60] : [8, 0.4, 40];
    if (e.model === "gpt-6-luna")
      rates = long ? [0.2, 0.02, 0.75] : [0.1, 0.01, 0.5];
    if (
      e.model === "gpt-image-2.6-flare" &&
      e.imageInput !== undefined &&
      e.imageInput <= input
    )
      return (
        ((input - e.imageInput) * 5 + e.imageInput * 8 + output * 30) / 1e6
      );
  }
  return rates
    ? // Input already includes writes. Add only the premium for each lifetime.
      ((input - cached + 0.25 * (e.write30m ?? 0) + 1.5 * (e.write12h ?? 0)) *
        rates[0] +
        cached * rates[1] +
        output * rates[2]) /
        1e6
    : null;
}
export class UsageStore {
  db: Database;
  constructor(
    path: string,
    private pricing = rates(),
    private budget = allowance.parse(process.env.MINISAGO_MONTHLY_CREDIT_USD),
  ) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS metering(started INTEGER PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS usage (
 day TEXT,guild TEXT,purpose TEXT,service TEXT,model TEXT,tool TEXT,
 calls INTEGER, failures INTEGER, ms INTEGER, input INTEGER,cached INTEGER,output INTEGER, missing INTEGER,cost REAL,priced INTEGER,
 PRIMARY KEY(day,guild,purpose,service,model,tool)) WITHOUT ROWID`);
    const columns = this.db
      .query<{ name: string }, []>("PRAGMA table_info(usage)")
      .all();
    for (const name of ["write30m", "write12h"]) {
      if (!columns.some((c) => c.name === name))
        this.db.exec(
          `ALTER TABLE usage ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`,
        );
    }
  }
  add(
    guild: string | undefined,
    purpose: string,
    value: unknown,
    now = Date.now(),
  ) {
    const e = event.parse(value);
    if (
      (e.cached ?? 0) + (e.write30m ?? 0) + (e.write12h ?? 0) >
      (e.input ?? 0)
    )
      throw Error("Invalid cached input count");
    const { input = 0, cached = 0, output = 0 } = e;
    const missing = Number(
      ["responses", "images", "jev"].includes(e.service) &&
        (e.input === undefined || e.output === undefined),
    );
    const cost = estimate(e, this.pricing);
    this.db
      .query(
        "INSERT INTO metering SELECT ? WHERE NOT EXISTS(SELECT 1 FROM metering)",
      )
      .run(now);
    this.db
      .query(
        `INSERT INTO usage(day,guild,purpose,service,model,tool,calls,failures,ms,input,cached,output,missing,cost,priced,write30m,write12h) VALUES(?,?,?,?,?,?,1,?,?,?,?,?,?,?,?,?,?)
 ON CONFLICT DO UPDATE SET calls=calls+1,failures=failures+excluded.failures,ms=ms+excluded.ms,input=input+excluded.input,cached=cached+excluded.cached,output=output+excluded.output,missing=missing+excluded.missing,cost=cost+excluded.cost,priced=priced+excluded.priced,write30m=write30m+excluded.write30m,write12h=write12h+excluded.write12h`,
      )
      .run(
        day(now),
        guild ?? "DM",
        purpose,
        e.service,
        e.model,
        e.tool ?? "",
        Number(e.failed),
        e.ms,
        input,
        cached,
        output,
        missing,
        cost ?? 0,
        Number(cost !== null),
        e.write30m ?? 0,
        e.write12h ?? 0,
      );
    this.db
      .query("DELETE FROM usage WHERE day < ?")
      .run(day(now - 89 * 86400000));
  }
  rows(days: number, now = Date.now()) {
    // JC Money's server names its own tools. Each call to one also records a request to Split.
    const splitTools = new Set(
      this.db
        .query(
          "SELECT DISTINCT tool FROM usage WHERE service='Split' AND tool<>''",
        )
        .all()
        .map((row) => (row as { tool: string }).tool),
    );
    return this.db
      .query("SELECT * FROM usage WHERE day>=? ORDER BY day")
      .all(day(now - (days - 1) * 86400000))
      .map((row) => {
        const r = row as { tool: string; purpose: string };
        return {
          ...r,
          feature:
            tools.get(r.tool) ??
            (splitTools.has(r.tool) ? "split" : undefined) ??
            (r.tool
              ? "Other tools"
              : r.purpose === "answer"
                ? "chatbot"
                : r.purpose === "social_action"
                  ? "ambient_reactions"
                  : r.purpose),
        };
      });
  }
  credit(now = Date.now(), guild?: string) {
    const { from, resets, start, end, days } = creditCycle(now);
    const row = this.db
      .query(
        `SELECT sum(cost) usd,sum(priced) priced,sum(calls-priced) unpriced FROM usage WHERE day>=? AND day<=? AND service IN ('responses','images','web_search') AND (? IS NULL OR guild=?)`,
      )
      .get(from, day(now), guild ?? null, guild ?? null) as {
      usd: number | null;
      priced: number | null;
      unpriced: number | null;
    };
    const estimatedPercent = row.priced ? (100 * row.usd!) / this.budget : null;
    const common = {
      from,
      resets,
      days,
      estimatedPercent,
      unpricedRequests: row.unpriced ?? 0,
    };

    const first = this.db.query("SELECT started FROM metering").get() as {
      started: number;
    } | null;
    const partial = !first || first.started > start || !!row.unpriced;
    if (guild !== undefined) return { ...common, partial };
    const remaining =
      partial || estimatedPercent === null
        ? null
        : Math.max(0, 100 - estimatedPercent);
    const exhaustion =
      remaining !== null && estimatedPercent && now - start >= DAY
        ? start + ((now - start) * 100) / estimatedPercent
        : null;
    return {
      ...common,
      monthlyUSD: this.budget,
      partial,
      estimatedRemainingPercent: remaining,
      projectedExhaustion:
        exhaustion !== null && exhaustion < end && exhaustion > now
          ? day(exhaustion)
          : null,
    };
  }
  summary(guild: string, days: number, now = Date.now()) {
    const from = day(now - (days - 1) * 86400000);
    const usage = this.db
      .query(
        `SELECT service,purpose,min(day) firstRecordedDay,sum(calls) requests,sum(failures) failures,sum(input) inputTokens,sum(cached) cachedInputTokens,sum(write30m) cacheWrite30mTokens,sum(write12h) cacheWrite12hTokens,sum(output) outputTokens,sum(missing) missingUsage FROM usage WHERE guild=? AND day>=? AND service IN ('responses','images','jev','web_search') GROUP BY service,purpose ORDER BY sum(input+output) DESC`,
      )
      .all(guild, from);
    return {
      from,
      through: day(now),
      timezone: "Asia/Taipei",
      currentCycle: this.credit(now, guild),
      usage,
      scope:
        "Recorded AI requests only. Shared FX research counts once under the first destination guild. Cached tokens are included in input. Missing usage is unknown. The currentCycle field is this guild’s estimated percentage of the shared monthly OpenAI allowance since tracking began within this cycle, independent of days. Excludes unpriced requests. If partial, state that coverage is incomplete. Never infer the account balance.",
    };
  }
}
let store: UsageStore | undefined;
export function usageStore() {
  return (store ??= new UsageStore(
    process.env.NODE_ENV === "test"
      ? ":memory:"
      : process.env.MINISAGO_USAGE_PATH?.trim() ||
          (process.env.NODE_ENV === "production"
            ? "/app/state/usage.sqlite"
            : ".data/usage.sqlite"),
  ));
}
export function recordUsage(
  guild: string | undefined,
  purpose: string,
  value: unknown,
) {
  try {
    usageStore().add(guild, purpose, value);
  } catch {
    console.warn("Could not record API usage.");
  }
}
export const toolContext = new AsyncLocalStorage<{
  guild?: string;
  tool: string;
}>();
export function measuredFetch(
  service: z.infer<typeof event>["service"],
): typeof fetch {
  return Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      const context = toolContext.getStore();
      if (!context) return fetch(...args);
      const start = Date.now();
      let failed = true;
      try {
        const response = await fetch(...args);
        failed = !response.ok;
        return response;
      } finally {
        recordUsage(context.guild, "answer", {
          tool: context.tool,
          service,
          model: "",
          failed,
          ms: Date.now() - start,
        });
      }
    },
    { preconnect: fetch.preconnect },
  );
}
