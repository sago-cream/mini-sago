import { isIP } from "node:net";
import { FileMcpOAuthProvider } from "./mcp-oauth";

export type T3Config = {
  url: string;
  credentialsPath: string;
  webUrl?: string;
};

export function t3Config(environment = process.env): T3Config | undefined {
  const configured = environment.MINISAGO_T3_URL?.trim();
  if (!configured) return undefined;
  const url = new URL(configured);
  const hostname = url.hostname.replace(/^\[|\]$/gu, "");
  const local =
    ["localhost", "127.0.0.1", "::1"].includes(hostname) ||
    (isIP(hostname) === 0 &&
      !hostname.includes(".") &&
      !hostname.includes(":"));
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && local))
  )
    throw new Error(
      "MINISAGO_T3_URL must be an HTTPS MCP URL, or HTTP on a local/container-local host, without embedded credentials.",
    );
  if (url.pathname === "/") url.pathname = "/mcp";
  const webUrl = environment.MINISAGO_T3_WEB_URL?.trim();
  if (webUrl) {
    const web = new URL(webUrl);
    if (
      web.protocol !== "https:" ||
      web.username ||
      web.password ||
      web.search ||
      web.hash ||
      web.pathname !== "/"
    )
      throw new Error(
        "MINISAGO_T3_WEB_URL must be an HTTPS origin without credentials.",
      );
  }
  return {
    url: url.toString(),
    ...(webUrl ? { webUrl: new URL(webUrl).origin } : {}),
    credentialsPath:
      environment.MINISAGO_T3_CREDENTIALS_PATH?.trim() ||
      (environment.NODE_ENV === "production"
        ? "/app/state/t3/oauth.json"
        : ".data/t3/oauth.json"),
  };
}

export class T3OAuthProvider extends FileMcpOAuthProvider {
  constructor(
    config: T3Config,
    authorize?: (url: URL) => void,
    redirectUrl?: string,
  ) {
    super(
      config,
      {
        name: "MiniSago Discord coding",
        label: "T3",
        login: "bun run t3:login",
      },
      authorize,
      redirectUrl,
    );
  }
}
