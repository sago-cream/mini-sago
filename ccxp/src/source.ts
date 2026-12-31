import { createHash } from "node:crypto";
import { chromium, type BrowserContext, type Page } from "playwright";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import {
  CCXP_LOGIN,
  CCXP_ORIGIN,
  CCXP_MEETINGS_PATH,
  type CcxpCategory,
} from "../../contracts/ccxp-meetings";

export class InteractiveLoginRequired extends Error {}

export class AuthRequired extends Error {
  constructor(
    public reason: "password_expired" | "login_required" = "login_required",
  ) {
    super(reason);
  }
}
export type MeetingLink = {
  id: string;
  category: CcxpCategory;
  title: string;
  url: string;
  sourceUrl: string;
  revision: string;
};
const documentId = (category: string, title: string) =>
  createHash("sha256")
    .update(`${category}\n${title}`)
    .digest("hex")
    .slice(0, 32);

function publicAcademicAttachment(url: URL, category: CcxpCategory) {
  return (
    (category === "13" || category === "14") &&
    url.origin === "https://academic.site.nthu.edu.tw" &&
    /^\/var\/file\/7\/1007\/img\/[\w/-]+\.pdf$/u.test(url.pathname) &&
    !url.search
  );
}

export function meetingLink(
  category: CcxpCategory,
  title: string,
  href: string,
  base: string,
): MeetingLink | undefined {
  const url = new URL(href, base);
  if (
    url.username ||
    url.password ||
    !(
      publicAcademicAttachment(url, category) ||
      (url.origin === CCXP_ORIGIN &&
        new RegExp(`^${CCXP_MEETINGS_PATH}view[0-9]*\\.php$`, "u").test(
          url.pathname,
        ) &&
        url.searchParams.get("l"))
    ) ||
    !title.trim() ||
    title.length > 1000
  )
    return;
  const cleanTitle = title.replace(/\s+/gu, " ").trim();
  // Protected links contain randomized ciphertext in `l`, even within one session.
  // Fingerprint stable listing metadata; only public attachments have stable URLs.
  const identity = publicAcademicAttachment(url, category)
    ? url.href
    : `${url.origin}${url.pathname}\n${category}\n${cleanTitle}`;
  return {
    revision: createHash("sha256").update(identity).digest("hex"),
    id: documentId(category, cleanTitle),
    category,
    title: cleanTitle,
    url: url.href,
    sourceUrl: publicAcademicAttachment(url, category)
      ? url.href
      : `${CCXP_ORIGIN}${CCXP_MEETINGS_PATH}${category}.php`,
  };
}

export async function submitLogin(
  page: Page,
  credentials: { account: string; password: string },
  redirectTimeoutMs = 15000,
) {
  await page.goto(CCXP_LOGIN, { waitUntil: "domcontentloaded" });
  if (
    (await page.locator('input[name="account"]').count()) &&
    (await page
      .locator(
        'div.cf-turnstile, script[src*="challenges.cloudflare.com/turnstile/"]',
      )
      .count()) &&
    !(await page.locator('input[name="passwd2"]').count())
  )
    throw new InteractiveLoginRequired();
  // The pinned ccxpLite extension runs its bundled model locally.
  await page.waitForFunction(
    () =>
      /^\d{6}$/u.test(
        (
          document.querySelector(
            'input[name="passwd2"]',
          ) as HTMLInputElement | null
        )?.value ?? "",
      ),
    undefined,
    { timeout: 15000 },
  );
  // Wait for the extension's form replacement before filling credentials.
  await page.locator('input[name="account"]').fill(credentials.account);
  await page.locator('input[name="passwd"]').fill(credentials.password);
  await page.locator('input[name="passwd"]').press("Enter");
  await page.waitForLoadState("domcontentloaded");
  try {
    await page.waitForURL(
      (url) =>
        url.pathname.endsWith("/select_entry.php") &&
        !!url.searchParams.get("ACIXSTORE"),
      { timeout: redirectTimeoutMs },
    );
  } catch {
    const text = await page.locator("body").innerText();
    throw new AuthRequired(
      /密碼[\s\S]{0,40}(?:到期|逾期|過期)|(?:請|必須)[\s\S]{0,15}(?:變更|更改|更新)密碼/u.test(
        text,
      )
        ? "password_expired"
        : "login_required",
    );
  }
  return new URL(page.url()).searchParams.get("ACIXSTORE")!;
}

export class CcxpSource {
  private constructor(
    private context: BrowserContext,
    private page: Page,

    private token: string,
  ) {}

  /** Only an operator launches this dedicated window. Never automate the challenge. */
  static async signIn(
    stateDir: string,
    credentials: { account: string; password: string },
  ) {
    const context = await chromium.launchPersistentContext(
      `${stateDir}/browser`,
      {
        channel: "chromium",
        headless: false,
        serviceWorkers: "block",
      },
    );
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(CCXP_LOGIN, { waitUntil: "domcontentloaded" });
      const origin = new URL(CCXP_LOGIN).origin;
      await page.waitForURL(
        (url) =>
          url.origin === origin &&
          url.pathname.endsWith("/select_entry.php") &&
          Boolean(url.searchParams.get("ACIXSTORE")),
        { timeout: 10 * 60_000 },
      );
      const token = new URL(page.url()).searchParams.get("ACIXSTORE");
      if (!token || new URL(page.url()).origin !== origin)
        throw new AuthRequired();
      const source = new CcxpSource(context, page, token);
      await source.list("1");
      const credentialHash = createHash("sha256")
        .update(JSON.stringify(credentials))
        .digest("hex");
      await writeFile(
        `${stateDir}/session.json.tmp`,
        JSON.stringify({ token, credentialHash }),
        { mode: 0o600 },
      );
      await rename(`${stateDir}/session.json.tmp`, `${stateDir}/session.json`);
    } finally {
      await context.close();
    }
  }

  static async open(options: {
    stateDir: string;
    extensionPath: string;
    ownCleanup?: (close: () => Promise<void>) => void;
    credentials: { account: string; password: string };
  }) {
    await mkdir(options.stateDir, { recursive: true, mode: 0o700 });
    const context = await chromium.launchPersistentContext(
      `${options.stateDir}/browser`,
      {
        channel: "chromium",
        headless: true,
        args: [
          `--disable-extensions-except=${options.extensionPath}`,
          `--load-extension=${options.extensionPath}`,
        ],
        serviceWorkers: "block",
      },
    );
    options.ownCleanup?.(() => context.close());
    try {
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        return url.origin === CCXP_ORIGIN ||
          url.protocol === "chrome-extension:"
          ? route.continue()
          : route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(20000);
      let token = "";
      const credentialHash = createHash("sha256")
        .update(JSON.stringify(options.credentials))
        .digest("hex");
      try {
        const stored = JSON.parse(
          await readFile(`${options.stateDir}/session.json`, "utf8"),
        );
        if (stored.credentialHash === credentialHash)
          token = stored.token ?? "";
      } catch {}
      const source = new CcxpSource(context, page, token);
      if (token) {
        try {
          await source.list("1");
          return source;
        } catch (error) {
          if (!(error instanceof AuthRequired)) throw error;
        }
      }
      await context.clearCookies();
      source.token = await submitLogin(page, options.credentials);
      // A login URL alone is insufficient: verify actual meeting access.
      await source.list("1");
      await writeFile(
        `${options.stateDir}/session.json`,
        JSON.stringify({ token: source.token, credentialHash }),
        { mode: 0o600 },
      );
      return source;
    } catch (error) {
      if (!options.ownCleanup) await context.close();
      throw error;
    }
  }

  async list(category: CcxpCategory): Promise<MeetingLink[]> {
    const url = new URL(`${CCXP_MEETINGS_PATH}${category}.php`, CCXP_ORIGIN);
    url.searchParams.set("ACIXSTORE", this.token);
    const response = await this.page.goto(url.href, {
      waitUntil: "domcontentloaded",
    });
    if (response && [401, 403].includes(response.status()))
      throw new AuthRequired();
    if (!response?.ok()) throw new Error("CCXP listing unavailable");
    const raw = await this.page.locator("a[href]").evaluateAll((es) =>
      es.map((e) => ({
        title: e.textContent ?? "",
        href: e.getAttribute("href")!,
      })),
    );
    const links = raw
      .map((r) => meetingLink(category, r.title, r.href, url.href))
      .filter((r): r is MeetingLink => !!r);
    if (!links.length) {
      // Never replace an index with a login page or an unrecognized layout.
      const body = await this.page.locator("body").innerText();
      if (/登入|登錄|密碼|login|ACIXSTORE/iu.test(body))
        throw new AuthRequired();
      throw new Error("CCXP meeting layout not recognized");
    }
    return [...new Map(links.map((link) => [link.id, link])).values()];
  }

  async download(
    link: MeetingLink,
  ): Promise<{ bytes: Uint8Array; contentType: string }> {
    if (new URL(link.url).origin !== CCXP_ORIGIN)
      return downloadMeeting(link, "");
    return downloadMeeting(link, "", (url) =>
      browserAttachment(this.page, url.href),
    );
  }

  close() {
    return this.context.close();
  }
}

const MAX_ATTACHMENT = 30 * 1024 * 1024;

// CCXP can return a blank 200 to HTTP clients outside the listing browser.
// Keep cookies in Chromium and reject redirects before they can leave the subtree.
export async function browserAttachment(page: Page, href: string) {
  const url = new URL(href);
  if (
    url.origin !== CCXP_ORIGIN ||
    !url.pathname.startsWith(CCXP_MEETINGS_PATH)
  )
    throw new Error("Invalid attachment");
  const result = await page.evaluate(
    async ({ href, max }) => {
      const response = await fetch(href, {
        mode: "same-origin",
        redirect: "error",
        signal: AbortSignal.timeout(60000),
      });
      if (!response.ok || !response.body) return { status: response.status };
      const reader = response.body.getReader();
      const parts: BlobPart[] = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > max) throw new Error("CCXP document too large");
          parts.push(value);
        }
      } finally {
        await reader.cancel();
      }
      if (!size) throw new Error("Empty attachment");
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1]!);
        reader.onerror = () => reject(new Error("Attachment read failed"));
        reader.readAsDataURL(new Blob(parts));
      });
      return {
        status: response.status,
        data,
        type: response.headers.get("content-type"),
      };
    },
    { href, max: MAX_ATTACHMENT },
  );
  return new Response(result.data ? Buffer.from(result.data, "base64") : null, {
    status: result.status,
    headers: { "content-type": result.type ?? "" },
  });
}

export async function downloadMeeting(
  link: MeetingLink,
  cookie: string,
  request: (url: URL, init: RequestInit) => Promise<Response> = fetch,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const headers = { cookie };
  let url = new URL(link.url);
  // Redirects remain inside the meeting subtree; never forward the session off-site.
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await request(url, {
      headers: url.origin === CCXP_ORIGIN ? headers : {},
      redirect: "manual",
      signal: AbortSignal.timeout(60000),
    });
    if (url.origin === CCXP_ORIGIN && [401, 403].includes(response.status))
      throw new AuthRequired();
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Invalid CCXP redirect");
      const next = new URL(location, url);
      if (
        next.username ||
        next.password ||
        !(
          (next.origin === CCXP_ORIGIN &&
            next.pathname.startsWith(CCXP_MEETINGS_PATH)) ||
          publicAcademicAttachment(next, link.category)
        )
      )
        throw new AuthRequired();
      url = next;
      continue;
    }
    if (!response.ok || !response.body)
      throw new Error("CCXP document unavailable");
    const max = MAX_ATTACHMENT;
    if (Number(response.headers.get("content-length")) > max) {
      await response.body.cancel();
      throw new Error("CCXP document too large");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > max) throw new Error("CCXP document too large");
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (/text\/html/iu.test(contentType)) {
      const text = new TextDecoder("big5").decode(bytes);
      if (
        /name\s*=\s*["']?(?:passwd|account)|(?:請先|重新|逾時)[^<]{0,15}登[入錄]/iu.test(
          text,
        )
      )
        throw new AuthRequired();
    }
    return { bytes, contentType };
  }
  throw new Error("Too many CCXP redirects");
}
