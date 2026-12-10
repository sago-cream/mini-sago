// Run manually after authorizing exactly one demo account with an approved cTrader Open API app.
// No orders, token stdout, or live endpoint. The one-time code belongs in a private environment file.
import { existsSync } from "node:fs";
import { CTraderDemoClient } from "../src/discord/fx-lab/ctrader-demo";
import { INITIAL_USD } from "../src/discord/fx-lab/account";
import {
  CTraderDemoWire,
  ctraderTokenPath,
  ctraderDemoConfig,
  enumIs,
  exchangeCTraderToken,
  int,
  list,
  persistCTraderToken,
} from "../src/discord/fx-lab/ctrader-transport";

async function authorize() {
  const clientId = process.env.MINISAGO_FX_LAB_CTRADER_CLIENT_ID?.trim();
  const clientSecret =
    process.env.MINISAGO_FX_LAB_CTRADER_CLIENT_SECRET?.trim();
  const code = process.env.MINISAGO_FX_LAB_CTRADER_AUTH_CODE?.trim();
  const redirect_uri = process.env.MINISAGO_FX_LAB_CTRADER_REDIRECT_URI?.trim();
  const tokenFile = ctraderTokenPath();
  if (
    !clientId ||
    !clientSecret ||
    !code ||
    !redirect_uri ||
    existsSync(tokenFile)
  )
    throw new Error(
      "Missing one-time authorization settings or token file already exists.",
    );
  const token = await exchangeCTraderToken(clientId, clientSecret, {
    code,
    redirect_uri,
  });
  const wire = await CTraderDemoWire.connect(0);
  try {
    await wire.request(2100, 2101, { clientId, clientSecret });
    const grant = await wire.request(2149, 2150, {
      accessToken: token.accessToken,
    });
    const accounts = list(grant.ctidTraderAccount);
    if (
      !enumIs(grant.permissionScope, "SCOPE_TRADE", 1) ||
      accounts.length !== 1 ||
      (accounts[0]!.isLive !== undefined && accounts[0]!.isLive !== false)
    )
      throw new Error(
        "Authorize exactly one dedicated demo account with trading scope.",
      );
    const accountId = int(accounts[0]!.ctidTraderAccountId);
    if (accountId <= 0) throw new Error("Invalid cTrader demo account ID.");
    const configured = process.env.MINISAGO_FX_LAB_CTRADER_ACCOUNT_ID;
    if (configured && Number(configured) !== accountId)
      throw new Error("Configured account differs from grant.");
    persistCTraderToken({ clientId, accountId, tokenFile }, token, Date.now());
    console.log(
      "Demo account authorized. Set MINISAGO_FX_LAB_CTRADER_ACCOUNT_ID=" +
        accountId,
    );
    console.log(
      "Rotating tokens saved to the configured private token file. Remove the one-time authorization code.",
    );
  } finally {
    wire.close();
  }
}
async function preflight() {
  const config = ctraderDemoConfig({
    ...process.env,
    MINISAGO_FX_LAB_PRACTICE_ENABLED: "true",
  });
  if (!config) throw new Error("Missing cTrader demo configuration.");
  const client = new CTraderDemoClient(config);
  try {
    const { snapshot } = await client.snapshot(undefined, () => new Date());
    if (
      Math.abs(snapshot.nav - INITIAL_USD) > 0.01 ||
      Math.abs(snapshot.balance - INITIAL_USD) > 0.01 ||
      Object.values(snapshot.units).some((units) => units !== 0)
    )
      throw new Error("Demo account must start flat with USD 10,000.");
    console.log(
      "Demo account preflight passed: flat USD 10,000, fresh broker quotes and supported symbol constraints.",
    );
    console.log(
      "Estimated minimum USD notionals: " +
        JSON.stringify(snapshot.minNotionalUsd),
    );
  } finally {
    client.close();
  }
}
try {
  if (process.argv.includes("--check")) await preflight();
  else await authorize();
} catch {
  console.error(
    "cTrader authorization/check did not complete. Check the approved app, grant, selected demo account, token file, initial balance and market availability. No orders were submitted.",
  );
  process.exitCode = 1;
}
