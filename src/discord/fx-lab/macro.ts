// Only allowlisted event types and dates enter the prompt. Never pass feed text or links through.
export const sources = {
  Fed: "https://www.federalreserve.gov/feeds/press_monetary.xml",
  ECB: "https://www.ecb.europa.eu/rss/press.html",
  FOMC: "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm",
};
export type MacroEvent = {
  source: keyof typeof sources;
  date: string;
  event: string;
};
export function releases(
  source: "Fed" | "ECB",
  xml: string,
  now: Date,
): MacroEvent[] {
  const items: MacroEvent[] = [];
  for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const body = match[1]!.replaceAll("<![CDATA[", "").replaceAll("]]>", "");
    const published = Date.parse(body.match(/<pubDate>([^<]+)</i)?.[1] ?? "");
    const title = body.match(/<title>([^<]+)</i)?.[1] ?? "";
    if (
      !Number.isFinite(published) ||
      published > +now ||
      +now - published > 30 * 86400000
    )
      continue;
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
      items.push({ source, event, date: new Date(published).toISOString() });
  }
  return items.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 2);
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
export async function macroEvents(now: Date) {
  return (
    await Promise.all(
      (Object.keys(sources) as (keyof typeof sources)[]).map(async (source) => {
        try {
          const data = await read(sources[source]);
          return source === "FOMC"
            ? calendar(data, now)
            : releases(source, data, now);
        } catch {
          console.warn("FX Lab optional source unavailable", source);
          return [];
        }
      }),
    )
  ).flat();
}
