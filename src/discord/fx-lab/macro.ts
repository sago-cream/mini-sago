import { decodeEntities } from "../jobs/job-utils";
export const sources = {
  Fed: "https://www.federalreserve.gov/feeds/press_monetary.xml",
  ECB: "https://www.ecb.europa.eu/rss/press.html",
  BEA: "https://apps.bea.gov/rss/rss.xml",
  BBC: "https://feeds.bbci.co.uk/news/business/rss.xml",
  FOMC: "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm",
};
export type MacroEvent = {
  source: keyof typeof sources;
  date: string;
  event: string;
  url?: string;
  excerpt?: string;
};
type Feed = Exclude<keyof typeof sources, "FOMC">;
const paths: Record<Feed, RegExp> = {
  Fed: /^https:\/\/www\.federalreserve\.gov\/newsevents\/pressreleases\/monetary\d{8}[a-z]\.htm$/,
  ECB: /^https:\/\/www\.ecb\.europa\.eu\/press\/[a-zA-Z0-9_~./-]+\.en\.html$/,
  BEA: /^https:\/\/www\.bea\.gov\/news\/\d{4}\/[a-zA-Z0-9-]+$/,
  BBC: /^https:\/\/www\.bbc\.(?:co\.uk|com)\/news\/(?:articles\/)?[a-zA-Z0-9-]+$/,
};
function sourceLink(source: Feed, raw: string) {
  const url = raw.trim().split("?")[0]!.replace("europa.eu//", "europa.eu/");
  return url.length <= 190 && paths[source].test(url) && !url.includes("..")
    ? url
    : undefined;
}
const plain = (value: string) =>
  decodeEntities(value.replace(/<[^>]*>/g, " "))
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/[\s\u0000-\u001f]+/g, " ")
    .trim();
export function releaseExcerpt(html: string) {
  const paragraphs = html
    .replace(/<(script|style|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi);
  return Array.from(paragraphs, (m) => plain(m[1]!))
    .filter(
      (p) =>
        p.length >= 55 &&
        /inflation|interest rates?|monetary policy|employment|economic activity|gdp|growth|federal funds/i.test(
          p,
        ),
    )
    .join(" ")
    .slice(0, 700);
}
export function releases(
  source: Feed,
  xml: string,
  now: Date,
  limit = 2,
): MacroEvent[] {
  const items: MacroEvent[] = [];
  for (const match of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const body = match[1]!.replaceAll("<![CDATA[", "").replaceAll("]]>", "");
    const published = Date.parse(body.match(/<pubDate>([^<]+)</i)?.[1] ?? "");
    const title = body.match(/<title>([^<]+)</i)?.[1] ?? "";
    if (
      !Number.isFinite(published) ||
      published > +now ||
      +now - published > 30 * 86400000
    )
      continue;
    const url = sourceLink(
      source,
      body.match(/<link>([^<]+)<\/link>/i)?.[1] ?? "",
    );
    if (source === "BEA" || source === "BBC") {
      if (
        !url ||
        !/inflation|interest rates?|economy|economic|gross domestic product|gdp|income and outlays|trade deficit|international transactions|central bank|bank of england|yen|dollar|sterling|eurozone|pound|federal reserve/i.test(
          title,
        )
      )
        continue;
      const summary = plain(
        body.match(/<description>([\s\S]*?)<\/description>/i)?.[1] ?? "",
      );
      items.push({
        source,
        event: source === "BEA" ? "economic release" : "business news",
        date: new Date(published).toISOString(),
        url,
        excerpt: plain(title + " " + summary).slice(0, 450),
      });
      continue;
    }
    const event = /FOMC statement|monetary policy decisions/i.test(title)
      ? "policy statement"
      : /minutes of|account of the monetary policy/i.test(title)
        ? "meeting minutes"
        : /economic bulletin|economic projections|economic outlook|inflation/i.test(
              title,
            )
          ? "economic update"
          : undefined;
    if (event)
      items.push({
        source,
        event,
        date: new Date(published).toISOString(),
        ...(url ? { url } : {}),
      });
  }
  return items.sort((a, b) => b.date.localeCompare(a.date)).slice(0, limit);
}
export function calendar(html: string, now: Date): MacroEvent[] {
  const dates: string[] = [];
  for (const year of html.split(/(?=\d{4} FOMC Meetings)/)) {
    if (!/^\d{4} FOMC Meetings/.test(year)) continue;
    for (const row of year.matchAll(
      /fomc-meeting__month[^>]*>\s*<strong>([A-Za-z]+)<\/strong>[\s\S]{0,200}?fomc-meeting__date[^>]*>\s*\d+-(\d+)\*?\s*<\/div>/g,
    )) {
      const date = Date.parse(
        row[1] + " " + row[2] + " " + year.slice(0, 4) + " UTC",
      );
      if (
        Number.isFinite(date) &&
        date >= Date.parse(now.toISOString().slice(0, 10)) &&
        date <= +now + 90 * 86400000
      )
        dates.push(new Date(date).toISOString().slice(0, 10));
    }
  }
  return dates
    .sort()
    .slice(0, 1)
    .map((date) => ({
      source: "FOMC",
      date,
      event: "scheduled meeting end (US date)",
    }));
}
async function read(url: string) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok || !response.body) throw Error("Feed unavailable");
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let text = "",
    size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      if ((size += chunk.value.byteLength) > 600000)
        throw Error("Feed too large");
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}
export async function macroEvents(now: Date, limit = 2) {
  return (
    await Promise.all(
      (Object.keys(sources) as (keyof typeof sources)[]).map(async (source) => {
        try {
          const data = await read(sources[source]);
          if (source === "FOMC") return calendar(data, now);
          const items = releases(source, data, now, limit);
          if (source === "Fed" || source === "ECB") {
            const article =
              items.find(
                (item) => item.url && item.event === "policy statement",
              ) ?? items.find((item) => item.url);
            if (article?.url) {
              try {
                article.excerpt =
                  releaseExcerpt(await read(article.url)) || undefined;
              } catch {
                console.warn("FX Lab optional article unavailable", source);
              }
            }
          }
          return items;
        } catch {
          console.warn("FX Lab optional source unavailable", source);
          return [];
        }
      }),
    )
  ).flat();
}
