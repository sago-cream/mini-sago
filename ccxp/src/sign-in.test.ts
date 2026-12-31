import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext } from "playwright";
import { CCXP_LOGIN } from "../../contracts/ccxp-meetings";
import { CcxpSource } from "./source";

test("interactive sign-in only saves a session after verified meeting access", async () => {
  const root = await mkdtemp(join(tmpdir(), "ccxp-sign-in-"));
  const session = join(root, "session.json");
  let authorized = false;
  let closes = 0;
  const landing = new URL("select_entry.php?ACIXSTORE=fixture", CCXP_LOGIN);
  const page = {
    goto: async () => ({ ok: () => true, status: () => 200 }),
    waitForURL: async (matches: (url: URL) => boolean) => {
      expect(
        matches(
          new URL("https://example.invalid/select_entry.php?ACIXSTORE=fixture"),
        ),
      ).toBe(false);
      expect(matches(landing)).toBe(true);
    },
    url: () => landing.href,
    locator: () => ({
      evaluateAll: async () =>
        authorized ? [{ href: "view.php?l=fixture", title: "Meeting" }] : [],
      innerText: async () => "login",
    }),
  };
  const launch = spyOn(chromium, "launchPersistentContext").mockResolvedValue({
    pages: () => [page],
    close: async () => {
      closes++;
    },
  } as unknown as BrowserContext);
  try {
    await writeFile(session, "previous");
    const credentials = { account: "test", password: "private-password" };
    await expect(CcxpSource.signIn(root, credentials)).rejects.toThrow();
    expect(await Bun.file(session).text()).toBe("previous");
    authorized = true;
    await CcxpSource.signIn(root, credentials);
    expect(await Bun.file(session).json()).toMatchObject({ token: "fixture" });
    expect(await Bun.file(session).text()).not.toContain(credentials.password);
    expect((await stat(session)).mode & 0o777).toBe(0o600);
    expect(closes).toBe(2);
  } finally {
    launch.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
