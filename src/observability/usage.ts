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
export class UsageStore {
  db: Database;
  constructor(
    path: string,
    private pricing = rates(),
  ) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec(`CREATE TABLE IF NOT EXISTS usage (
 day TEXT,guild TEXT,purpose TEXT,service TEXT,model TEXT,tool TEXT,
 calls INTEGER, failures INTEGER, ms INTEGER, input INTEGER,cached INTEGER,output INTEGER, missing INTEGER,cost REAL,priced INTEGER,
 PRIMARY KEY(day,guild,purpose,service,model,tool)) WITHOUT ROWID`);
  }
  add(
    guild: string | undefined,
    purpose: string,
    value: unknown,
    now = Date.now(),
  ) {
    const e = event.parse(value);
    if ((e.cached ?? 0) > (e.input ?? 0))
      throw Error("Invalid cached input count");
    const { input = 0, cached = 0, output = 0 } = e;
    const missing = Number(
      ["responses", "images", "jev"].includes(e.service) &&
        (e.input === undefined || e.output === undefined),
    );
    const price =
      !missing && e.input !== undefined && Object.hasOwn(this.pricing, e.model)
        ? this.pricing[e.model]
        : undefined;
    const cost = price
      ? ((input - cached) * price[0] + cached * price[1] + output * price[2]) /
        1e6
      : 0;
    this.db
      .query(
        `INSERT INTO usage VALUES(?,?,?,?,?,?,1,?,?,?,?,?,?,?,?)
 ON CONFLICT DO UPDATE SET calls=calls+1,failures=failures+excluded.failures,ms=ms+excluded.ms,input=input+excluded.input,cached=cached+excluded.cached,output=output+excluded.output,missing=missing+excluded.missing,cost=cost+excluded.cost,priced=priced+excluded.priced`,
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
        cost,
        Number(!!price),
      );
    this.db
      .query("DELETE FROM usage WHERE day < ?")
      .run(day(now - 89 * 86400000));
  }
  rows(days: number, now = Date.now()) {
    return this.db
      .query("SELECT * FROM usage WHERE day>=? ORDER BY day")
      .all(day(now - (days - 1) * 86400000))
      .map((row) => {
        const r = row as { tool: string; purpose: string };
        return {
          ...r,
          feature:
            tools.get(r.tool) ??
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
  summary(guild: string, days: number, now = Date.now()) {
    const from = day(now - (days - 1) * 86400000);
    const usage = this.db
      .query(
        `SELECT service,purpose,min(day) firstRecordedDay,sum(calls) requests,sum(failures) failures,sum(input) inputTokens,sum(cached) cachedInputTokens,sum(output) outputTokens,sum(missing) missingUsage FROM usage WHERE guild=? AND day>=? AND service IN ('responses','images','jev','web_search') GROUP BY service,purpose ORDER BY sum(input+output) DESC`,
      )
      .all(guild, from);
    return {
      from,
      through: day(now),
      timezone: "Asia/Taipei",
      usage,
      scope:
        "Recorded AI requests only. Shared FX research counts once under the first destination guild. Cached tokens are included in input. Missing usage is unknown. No billing or quota balance available.",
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
