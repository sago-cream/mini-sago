import { test, expect } from "bun:test";
import { chromium } from "playwright";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  browserAttachment,
  submitLogin,
  InteractiveLoginRequired,
} from "./source";
import { CCXP_LOGIN } from "../../contracts/ccxp-meetings";

const extension = process.env.CCXP_TEST_EXTENSION;
// Explicit opt-in so the core suite never installs or starts a browser implicitly.
test.skipIf(!extension)(
  "released ccxpLite fills the login challenge in headless Chromium; expiry is detected",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "ccxp-browser-"));
    const context = await chromium.launchPersistentContext(root, {
      channel: "chromium",
      headless: true,
      args: [
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
      ],
    });
    let expired = false;
    let submitted = false;
    try {
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.protocol === "chrome-extension:") {
          await route.continue();
          return;
        }
        if (url.pathname.endsWith("auth_img.php")) {
          await route.fulfill({
            contentType: "image/png",
            body: Buffer.from(
              await Bun.file(
                new URL("../test-fixtures/captcha.png", import.meta.url),
              ).arrayBuffer(),
            ),
          });
          return;
        }
        if (url.pathname.endsWith("pre_select_entry.php")) {
          const data = new URLSearchParams(route.request().postData() ?? "");
          expect(data.get("account")).toBe("fixture-account");
          expect(data.get("passwd")).toBe("fixture-password");
          expect(data.get("passwd2")).toMatch(/^\d{6}$/u);
          submitted = true;
          await route.fulfill(
            expired
              ? {
                  contentType: "text/html; charset=utf-8",
                  body: "<body>密碼已到期，請更新密碼</body>",
                }
              : {
                  contentType: "text/html",
                  body: `<script>location.href=${JSON.stringify(`${CCXP_LOGIN}select_entry.php?ACIXSTORE=fixture-token`)}</script>`,
                },
          );
          return;
        }
        if (url.pathname.endsWith("select_entry.php")) {
          await route.fulfill({
            contentType: "text/html",
            body: "<body>fixture signed in</body>",
          });
          return;
        }
        if (url.href === CCXP_LOGIN) {
          await route.fulfill({
            contentType: "text/html; charset=utf-8",
            body: `<html><body><table><tr><td><form name="form1" method="post" action="pre_select_entry.php"><span>帳號</span><input name="account"><span>密碼</span><input type="password" name="passwd"><span>驗證碼</span><input name="passwd2"><img src="auth_img.php"><input type="submit" value="登入"></form></td></tr></table></body></html>`,
          });
          return;
        }
        await route.abort();
      });
      const page = await context.newPage();
      const credentials = {
        account: "fixture-account",
        password: "fixture-password",
      };
      expect(await submitLogin(page, credentials)).toBe("fixture-token");
      expect(submitted).toBe(true);
      expired = true;
      // The expired fixture never redirects. Only shorten that final URL wait.
      await expect(submitLogin(page, credentials, 500)).rejects.toMatchObject({
        reason: "password_expired",
      });
    } finally {
      await context.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  60000,
);

test.skipIf(!extension)(
  "interactive challenge never submits the form",
  async () => {
    const browser = await chromium.launch({ channel: "chromium" });
    try {
      const page = await browser.newPage();
      let posts = 0;
      await page.route("**/*", async (route) => {
        if (route.request().method() === "POST") posts++;
        await route.fulfill({
          contentType: "text/html",
          body: '<form method="post"><input name="account"><input name="passwd"><div class="cf-turnstile"></div></form>',
        });
      });
      await expect(
        submitLogin(page, { account: "fixture", password: "fixture" }),
      ).rejects.toBeInstanceOf(InteractiveLoginRequired);
      expect(await page.locator("input[name=account]").inputValue()).toBe("");
      expect(await page.locator("input[name=passwd]").inputValue()).toBe("");
      expect(posts).toBe(0);
    } finally {
      await browser.close();
    }
  },
);

test.skipIf(!extension)(
  "browser attachments preserve binary data and reject blank bodies and redirects",
  async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const root = CCXP_LOGIN + "OT/SCRT/2/";
      const bytes = Buffer.from([37, 80, 68, 70, 45, 0, 255, 128]);
      await page.route("**/*", (route) => {
        const url = route.request().url();
        if (url.endsWith("redirect"))
          return route.fulfill({
            status: 302,
            headers: { Location: root + "pdf" },
          });
        if (url.endsWith("pdf"))
          return route.fulfill({ body: bytes, contentType: "application/pdf" });
        return route.fulfill({ body: "", contentType: "text/html" });
      });
      await page.goto(root);
      const res = await browserAttachment(page, root + "pdf");
      expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
      for (const href of [
        root + "blank",
        root + "redirect",
        CCXP_LOGIN,
        "https://example.org/",
      ])
        await expect(browserAttachment(page, href)).rejects.toThrow();
    } finally {
      await browser.close();
    }
  },
);
