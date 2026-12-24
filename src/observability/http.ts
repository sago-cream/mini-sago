import { timingSafeEqual } from "node:crypto";
import { usageStore } from "./usage";

export function usageRequest(request: Request) {
  const url = new URL(request.url);
  const headers = new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
  });
  if (request.method !== "GET")
    return new Response(null, { status: 405, headers });
  if (url.pathname === "/usage" || url.pathname === "/dashboard.js") {
    const js = url.pathname.endsWith(".js");
    headers.set(
      "Content-Type",
      js ? "text/javascript" : "text/html; charset=utf-8",
    );
    return new Response(
      Bun.file(import.meta.dir + (js ? "/dashboard.js" : "/usage.html")),
      { headers },
    );
  }
  const secret = process.env.MINISAGO_USAGE_TOKEN?.trim();
  if (!secret || secret.length < 32)
    return new Response(null, { status: 503, headers });
  const value = Buffer.from(request.headers.get("Authorization") ?? "");
  const expected = Buffer.from("Bearer " + secret);
  if (value.length !== expected.length || !timingSafeEqual(value, expected))
    return new Response(null, { status: 401, headers });
  const days = Number(url.searchParams.get("days") ?? 7);
  if (!Number.isInteger(days) || days < 1 || days > 90)
    return new Response(null, { status: 400, headers });
  try {
    return Response.json(usageStore().rows(days), { headers });
  } catch {
    return new Response(null, { status: 500, headers });
  }
}
