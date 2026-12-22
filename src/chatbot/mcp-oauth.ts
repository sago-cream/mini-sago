import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

type Credentials = {
  serverUrl: string;
  redirectUrl: string;
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  tokensExpiresAt?: string;
  verifier?: string;
};

/** Persist a dedicated MCP OAuth grant on the host, bound to its server URL. */
export class FileMcpOAuthProvider implements OAuthClientProvider {
  private value: Credentials;
  private readonly stateValue = randomUUID();

  constructor(
    private config: { url: string; credentialsPath: string },
    private application: {
      name: string;
      label: string;
      login: string;
      scope?: string;
      refresh?: boolean;
    },
    private authorize?: (url: URL) => void,
    redirectUrl = "http://127.0.0.1:38471/callback",
  ) {
    this.value = { serverUrl: config.url, redirectUrl };
    this.reload();
  }
  private reload() {
    try {
      const value: Credentials = JSON.parse(
        readFileSync(this.config.credentialsPath, "utf8"),
      );
      if (value.serverUrl !== this.config.url)
        throw new Error(
          `The saved ${this.application.label} grant belongs to another environment. Run ${this.application.login}.`,
        );
      this.value = value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.value = {
        serverUrl: this.config.url,
        redirectUrl: this.value.redirectUrl,
      };
    }
  }
  get redirectUrl() {
    return this.value.redirectUrl;
  }
  get clientMetadata() {
    return {
      client_name: this.application.name,
      redirect_uris: [this.redirectUrl],
      grant_types: this.application.refresh
        ? ["authorization_code", "refresh_token"]
        : ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(this.application.scope ? { scope: this.application.scope } : {}),
    };
  }
  state() {
    return this.stateValue;
  }
  clientInformation() {
    this.reload();
    return this.value.client;
  }
  saveClientInformation(client: OAuthClientInformationMixed) {
    this.reload();
    this.value.client = client;
    this.save();
  }
  tokens() {
    // The host can renew the dedicated grant while this transport stays open.
    this.reload();
    return this.value.tokens;
  }
  saveTokens(tokens: OAuthTokens) {
    this.reload();
    this.value.tokens = tokens;
    this.value.tokensExpiresAt = tokens.expires_in
      ? new Date(Date.now() + tokens.expires_in * 1_000).toISOString()
      : undefined;
    this.save();
  }
  saveCodeVerifier(verifier: string) {
    this.reload();
    this.value.verifier = verifier;
    this.save();
  }
  codeVerifier() {
    this.reload();
    if (!this.value.verifier)
      throw new Error(
        `${this.application.label} sign-in has no code verifier.`,
      );
    return this.value.verifier;
  }
  redirectToAuthorization(url: URL) {
    if (!this.authorize)
      throw new Error(
        `${this.application.label} sign-in required. Run ${this.application.login} on the bot host.`,
      );
    this.authorize(url);
  }
  invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ) {
    this.reload();
    if (scope === "all" || scope === "client") delete this.value.client;
    if (scope === "all" || scope === "tokens") {
      delete this.value.tokens;
      delete this.value.tokensExpiresAt;
    }
    if (scope === "all" || scope === "verifier") delete this.value.verifier;
    this.save();
  }
  private save() {
    mkdirSync(dirname(this.config.credentialsPath), {
      recursive: true,
      mode: 0o700,
    });
    const temporary = `${this.config.credentialsPath}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.value), { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, this.config.credentialsPath);
  }
}
