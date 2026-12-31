import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { meetingLink, AuthRequired, downloadMeeting } from "./source";
import { extractPages } from "./extract";
import { syncMeetings } from "./sync";
import { readDocuments } from "./store";

const base =
  "https://www.ccxp.nthu.edu.tw/ccxp/INQUIRE/OT/SCRT/2/1.php?ACIXSTORE=secret";
test("observed CCXP view links accept duplicate session parameters but never publish secrets", () => {
  const link = meetingLink(
    "1",
    "  114學年度第4次校務會議紀錄(1150602)\n",
    "view.php?ACIXSTORE=&l=opaque&ACIXSTORE=secret",
    base,
  )!;
  expect(link.sourceUrl).toBe(base.split("?")[0]);
  expect(
    meetingLink("1", link.title, "view4.php?l=other&ACIXSTORE=new", base)?.id,
  ).toBe(link.id);
  for (const href of [
    "?ACIXSTORE=secret",
    "https://evil.test/view.php?l=x",
    "../../passwd.php?l=x",
    "javascript:alert(1)",
  ])
    expect(meetingLink("1", "record", href, base)).toBeUndefined();
});

test("HTML extraction removes executable text and handles Chinese", async () => {
  const pages = await extractPages(
    new TextEncoder().encode(
      "<html><script>secret()</script><style>hidden</style><body><h1>校務會議</h1><p>宿舍預算</p></body></html>",
    ),
    "text/html; charset=utf-8",
  );
  expect(pages?.join("")).toContain("宿舍預算");
  expect(pages?.join("")).not.toContain("secret");
  expect(pages?.join("").match(/宿舍預算/gu)).toHaveLength(1);
  expect(
    await extractPages(new Uint8Array([0, 1]), "application/msword"),
  ).toBeNull();
});

test("sync preserves good data on expiry, reports partial coverage, and removes withdrawn records", async () => {
  const root = await mkdtemp(join(tmpdir(), "ccxp-sync-"));
  try {
    const path = join(root, "index.sqlite");
    const links = [1, 2].map(
      (n) =>
        meetingLink(
          "1",
          `第${n}次校務會議`,
          `view.php?l=${n}&ACIXSTORE=secret`,
          base,
        )!,
    );
    let listed = links;
    let expired = false;
    let downloads = 0;
    const source = {
      list: async () => listed,
      download: async () => {
        downloads++;
        if (expired) throw new AuthRequired();
        return {
          bytes: new TextEncoder().encode("<p>宿舍預算</p>"),
          contentType: "text/html; charset=utf-8",
        };
      },
    };
    const now = new Date("2026-09-24T00:00:00Z");
    expect(
      await syncMeetings(source, path, { budget: 1, now, categories: ["1"] }),
    ).toMatchObject({ listed: 2, indexed: 1, pending: 1 });
    expect(readDocuments(path)).toHaveLength(1);
    expect(
      await syncMeetings(source, path, { now, categories: ["1"] }),
    ).toMatchObject({ indexed: 2, pending: 0 });
    expect(downloads).toBe(2);
    const before = await Bun.file(path).arrayBuffer();
    expired = true;
    await expect(
      syncMeetings(source, path, {
        now: new Date("2026-10-26"),
        categories: ["1"],
      }),
    ).rejects.toThrow(AuthRequired);
    expect(await Bun.file(path).arrayBuffer()).toEqual(before);
    expired = false;
    listed = [links[1]];
    await syncMeetings(source, path, { now, categories: ["1"] });
    expect(readDocuments(path).map((d) => d.id)).toEqual([links[1].id]);
    expect(JSON.stringify(readDocuments(path))).not.toContain("ACIXSTORE");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("public academic PDFs use no CCXP cookies and redirects never leave approved hosts", async () => {
  const publicUrl =
    "https://academic.site.nthu.edu.tw/var/file/7/1007/img/4647/393127011.pdf";
  const link = meetingLink("13", "教務會議", publicUrl, base)!;
  expect(link.sourceUrl).toBe(publicUrl);
  expect(meetingLink("1", "wrong category", publicUrl, base)).toBeUndefined();
  expect(
    meetingLink("13", "token leak", publicUrl + "?ACIXSTORE=secret", base),
  ).toBeUndefined();
  const seen: RequestInit[] = [];
  const request = (async (_url: unknown, init?: RequestInit) => {
    seen.push(init!);
    return new Response("%PDF-test", {
      headers: { "content-type": "application/pdf" },
    });
  }) as typeof fetch;
  await downloadMeeting(link, "private-cookie", request);
  expect(seen[0].headers).toEqual({});
  const protectedLink = meetingLink(
    "1",
    "紀錄",
    "view.php?l=opaque&ACIXSTORE=secret",
    base,
  )!;
  await downloadMeeting(protectedLink, "private-cookie", request);
  expect(seen[1].headers).toEqual({ cookie: "private-cookie" });
  let requests = 0;
  const redirect = (async () => {
    requests++;
    return new Response(null, {
      status: 302,
      headers: { location: "https://evil.test/steal" },
    });
  }) as unknown as typeof fetch;
  await expect(
    downloadMeeting(protectedLink, "private-cookie", redirect),
  ).rejects.toThrow(AuthRequired);
  expect(requests).toBe(1);
  const huge = (async () =>
    new Response("x", {
      headers: { "content-length": String(31 * 1024 * 1024) },
    })) as unknown as typeof fetch;
  await expect(
    downloadMeeting(protectedLink, "private-cookie", huge),
  ).rejects.toThrow("too large");
});

test("a bounded backfill visits newest records across categories before older records", async () => {
  const root = await mkdtemp(join(tmpdir(), "ccxp-fair-"));
  try {
    const path = join(root, "index.sqlite");
    const source = {
      list: async (category: "1" | "4") =>
        [1, 2].map(
          (n) => meetingLink(category, `record ${n}`, `view.php?l=${n}`, base)!,
        ),
      download: async () => ({
        bytes: new TextEncoder().encode("<p>text</p>"),
        contentType: "text/html; charset=utf-8",
      }),
    };
    await syncMeetings(source as Parameters<typeof syncMeetings>[0], path, {
      categories: ["1", "4"],
      budget: 2,
    });
    expect(readDocuments(path).map((d) => [d.category, d.title])).toEqual([
      ["1", "record 1"],
      ["4", "record 1"],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("PDF downloads become searchable pages with correct provenance", async () => {
  const root = await mkdtemp(join(tmpdir(), "ccxp-pdf-"));
  try {
    const path = join(root, "index.sqlite");
    const link = meetingLink("1", "校務會議", "view.php?l=fixture", base)!;
    const source = {
      list: async () => [link],
      download: async () => ({
        bytes: new Uint8Array(
          await Bun.file(
            new URL("../test-fixtures/meeting.pdf", import.meta.url),
          ).arrayBuffer(),
        ),
        contentType: "application/pdf",
      }),
    };
    expect(
      await syncMeetings(source, path, { categories: ["1"] }),
    ).toMatchObject({ indexed: 1, pending: 0 });
    expect(readDocuments(path)[0]).toMatchObject({
      pageKind: "page",
      pages: ["Campus budget approved."],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("new and changed attachments precede backfill, persist freshness after failure, and ignore session rotation", async () => {
  const root = await mkdtemp(join(tmpdir(), "ccxp-freshness-"));
  try {
    const path = join(root, "index.sqlite");
    const link = (
      n: number,
      attachment = String(n),
      session = "secret",
      endpoint = "view.php",
    ) =>
      meetingLink(
        "1",
        `record ${n}`,
        `${endpoint}?l=${attachment}&ACIXSTORE=${session}`,
        base,
      )!;
    let links = [link(1), link(2), link(3)];
    let broken = false;
    const fetched: string[] = [];
    const source = {
      list: async () => links,
      download: async (l: ReturnType<typeof link>) => {
        fetched.push(l.title);
        if (broken && l.title === "record 4")
          throw new Error("transient download failure");
        return {
          bytes: new TextEncoder().encode("<p>text</p>"),
          contentType: "text/html; charset=utf-8",
        };
      },
    };
    const options = {
      categories: ["1"] as ["1"],
      now: new Date("2026-09-24"),
      budget: 1,
    };
    await syncMeetings(source, path, options);
    expect(fetched.splice(0)).toEqual(["record 1"]);
    // A new record deep in a listing must beat its older uncached entries.
    links = [
      link(1, "different-randomized-key", "rotated"),
      link(2),
      link(3),
      link(4),
    ];
    broken = true;
    await syncMeetings(source, path, options);
    expect(fetched.splice(0)).toEqual(["record 4"]);
    broken = false;
    await syncMeetings(source, path, options);
    expect(fetched.splice(0)).toEqual(["record 4"]);
    links[0] = link(1, "revised-attachment", "new-session", "view4.php");
    await syncMeetings(source, path, options);
    expect(fetched.splice(0)).toEqual(["record 1"]);
    await syncMeetings(source, path, { ...options, budget: 10 });
    expect(fetched.splice(0)).toEqual(["record 2", "record 3"]);
    await syncMeetings(source, path, {
      ...options,
      now: new Date("2026-09-25"),
    });
    expect(fetched).toEqual([]);
    const db = new Database(path, { readonly: true });
    const manifest = db
      .query<
        { value: string },
        []
      >("SELECT value FROM metadata WHERE key='listings'")
      .get()!.value;
    db.close();
    expect(manifest).not.toMatch(/secret|session|ACIXSTORE|revised-attachment/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("upgrading randomized-key fingerprints preserves cached text and advances backfill", async () => {
  const root = await mkdtemp(join(tmpdir(), "ccxp-manifest-upgrade-"));
  try {
    const path = join(root, "index.sqlite");
    let iteration = 0;
    const downloads: string[] = [];
    const source = {
      list: async () =>
        [1, 2].map(
          (n) =>
            meetingLink(
              "1",
              `record ${n}`,
              `view.php?l=random-${++iteration}&ACIXSTORE=session`,
              base,
            )!,
        ),
      download: async (link: { title: string }) => {
        downloads.push(link.title);
        return {
          bytes: new TextEncoder().encode("<p>text</p>"),
          contentType: "text/html; charset=utf-8",
        };
      },
    };
    const options = { categories: ["1"] as ["1"], budget: 1 };
    await syncMeetings(source, path, options);
    const db = new Database(path);
    db.query("DELETE FROM metadata WHERE key='listingsVersion'").run();
    db.query("UPDATE metadata SET value=? WHERE key='listings'").run(
      JSON.stringify({
        [readDocuments(path)[0].id]: {
          revision: "old-randomized-key",
          fresh: true,
        },
      }),
    );
    db.close();
    expect(await syncMeetings(source, path, options)).toMatchObject({
      indexed: 2,
      pending: 0,
    });
    expect(downloads).toEqual(["record 1", "record 2"]);
    await syncMeetings(source, path, options);
    expect(downloads).toHaveLength(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("listing fingerprints ignore private ciphertext but track public PDF URLs", () => {
  const a = meetingLink(
    "1",
    "record",
    "view.php?l=random-a&ACIXSTORE=one",
    base,
  )!;
  const b = meetingLink(
    "1",
    "record",
    "view.php?l=random-b&ACIXSTORE=two",
    base,
  )!;
  expect(a.id).toBe(b.id);
  expect(a.revision).toBe(b.revision);
  const publicBase =
    "https://academic.site.nthu.edu.tw/var/file/7/1007/img/4647/";
  const c = meetingLink("13", "record", publicBase + "one.pdf", base)!;
  const d = meetingLink("13", "record", publicBase + "two.pdf", base)!;
  expect(c.id).toBe(d.id);
  expect(c.revision).not.toBe(d.revision);
});

test("legacy public attachments refresh changed URLs even after an incorrect migration", async () => {
  const root = await mkdtemp(join(tmpdir(), "ccxp-legacy-"));
  try {
    for (const legacy of [true, false]) {
      const path = join(root, String(legacy));
      const link = (name: string) =>
        meetingLink(
          "13",
          "record",
          "https://academic.site.nthu.edu.tw/var/file/7/1007/img/4647/" +
            name +
            ".pdf",
          base,
        )!;
      let current = link("old");
      let attempts = 0;
      const source = {
        list: async () => [current],
        download: async () => {
          attempts++;
          if (attempts === 2) throw new Error("offline");
          return {
            bytes: new TextEncoder().encode("<p>fixture</p>"),
            contentType: "text/html; charset=utf-8",
          };
        },
      };
      const options = { categories: ["13"] as ["13"] };
      await syncMeetings(source, path, options);
      current = link("new");
      const db = new Database(path);
      if (legacy) db.exec("DELETE FROM metadata WHERE key='listingsVersion'");
      else
        db.query("UPDATE metadata SET value=? WHERE key='listings'").run(
          JSON.stringify({
            [current.id]: {
              revision: current.revision,
              fetchedRevision: current.revision,
              fresh: false,
            },
          }),
        );
      db.close();
      expect((await syncMeetings(source, path, options)).pending).toBe(1);
      expect(readDocuments(path)[0].sourceUrl).toBe(link("old").sourceUrl);
      expect((await syncMeetings(source, path, options)).pending).toBe(0);
      expect(readDocuments(path)[0].sourceUrl).toBe(current.sourceUrl);
      await syncMeetings(source, path, options);
      expect(attempts).toBe(3);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("script-only HTML cannot overwrite a cached meeting or complete a new one", async () => {
  const root = await mkdtemp(join(tmpdir(), "ccxp-empty-"));
  try {
    const path = join(root, "index.sqlite");
    const links = ["first", "second"].map(
      (title) => meetingLink("1", title, "view.php?l=x", base)!,
    );
    let valid = true;
    const source = {
      list: async () => (valid ? links.slice(0, 1) : links),
      download: async () => ({
        bytes: new TextEncoder().encode(
          valid ? "<p>budget</p>" : "<script>alert(1)</script>",
        ),
        contentType: "text/html; charset=utf-8",
      }),
    };
    await syncMeetings(source, path, {
      categories: ["1"],
      now: new Date("2026-10-01"),
    });
    const before = readDocuments(path);
    valid = false;
    expect(
      await syncMeetings(source, path, {
        categories: ["1"],
        now: new Date("2026-12-01"),
      }),
    ).toMatchObject({ indexed: 1, empty: 0, pending: 2 });
    expect(readDocuments(path)).toEqual(before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
