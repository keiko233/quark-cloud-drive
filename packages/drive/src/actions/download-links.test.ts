import { expect, test } from "bun:test";
import type { CdpBrowser, CdpCookie, CdpPage } from "../browser/cdp-client.ts";
import { setBrowser } from "../browser/context.ts";
import { QUARK_HOME_PAGE_URL } from "../consts.ts";
import { QuarkInputError } from "../download-targets.ts";
import {
  captureQuarkDownloadAuth,
  clearDownloadTargetCache,
  FALLBACK_QUARK_PC_USER_AGENT,
  prepareDownloadLink,
  resolveStreamDownloadTarget,
} from "./download-links.ts";

test("captureQuarkDownloadAuth flushes missing or expiring __puus via auth/pc/flush", async () => {
  clearDownloadTargetCache();
  let flushed = false;
  const page: CdpPage = {
    url: () => QUARK_HOME_PAGE_URL,
    waitForLoadState: async () => {},
    getCookies: async (): Promise<CdpCookie[]> =>
      flushed
        ? [
          {
            name: "__pus",
            value: "pus-1",
            domain: ".quark.cn",
            path: "/",
            expires: 2_000_000_000,
            httpOnly: true,
          },
          {
            name: "__puus",
            value: "fresh-puus",
            domain: ".quark.cn",
            path: "/",
            expires: 2_000_000_000,
            httpOnly: true,
          },
        ]
        : [
          {
            name: "__pus",
            value: "pus-1",
            domain: ".quark.cn",
            path: "/",
            expires: 2_000_000_000,
            httpOnly: true,
          },
        ],
    evaluate: async (_fn: unknown, arg?: unknown) => {
      if (!arg) {
        return "Mozilla/5.0 quark-cloud-drive/3.2.6 Electron/18.3.5 Channel/pckk_other_ch";
      }
      const req = arg as { url: string };
      if (req.url.includes("/1/clouddrive/auth/pc/flush")) {
        flushed = true;
        return { status: 200, text: JSON.stringify({ code: 0, data: {} }) };
      }
      throw new Error(`unexpected renderer call: ${req.url}`);
    },
    bringToFront: async () => {},
    waitForFunction: async () => {
      throw new Error("unused");
    },
    mouse: { click: async () => {} },
    on: () => {},
  };

  const auth = await captureQuarkDownloadAuth(page, { nowMs: 1_800_000_000_000 });
  expect(flushed).toBe(true);
  expect(auth.cookieHeader).toContain("__pus=pus-1");
  expect(auth.cookieHeader).toContain("__puus=fresh-puus");
  expect(auth.userAgent).toContain("quark-cloud-drive/3.2.6");
});

test("captureQuarkDownloadAuth falls back to omitting stale __puus when auth/pc/flush leaves it unchanged", async () => {
  clearDownloadTargetCache();
  let fallbackCalls = 0;
  const page: CdpPage = {
    url: () => QUARK_HOME_PAGE_URL,
    waitForLoadState: async () => {},
    getCookies: async (): Promise<CdpCookie[]> => [
      {
        name: "__pus",
        value: "pus-base",
        domain: ".quark.cn",
        path: "/",
        expires: 2_000_000_000,
      },
      {
        name: "__puus",
        value: "stale-puus",
        domain: ".quark.cn",
        path: "/",
        expires: 2_000_000_000,
      },
    ],
    evaluate: async (_fn: unknown, arg?: unknown) => {
      if (!arg) return "Mozilla/5.0 Chrome/120.0"; // non-Quark UA -> uses PC fallback
      return { status: 200, text: JSON.stringify({ code: 0, data: {} }) };
    },
    bringToFront: async () => {},
    waitForFunction: async () => {
      throw new Error("unused");
    },
    mouse: { click: async () => {} },
    on: () => {},
  };

  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    fallbackCalls++;
    const headers = new Headers(init?.headers);
    expect(headers.get("cookie")).toBe("__pus=pus-base");
    return new Response("{}", {
      status: 200,
      headers: {
        "set-cookie": "__puus=rotated-via-set-cookie; Path=/; Domain=.quark.cn; HttpOnly",
      },
    });
  }) as unknown as typeof fetch;

  const auth = await captureQuarkDownloadAuth(page, {
    forceFlush: true,
    nowMs: 1_800_000_000_000,
    fetchImpl: fakeFetch,
  });

  expect(fallbackCalls).toBe(1);
  expect(auth.userAgent).toBe(FALLBACK_QUARK_PC_USER_AGENT);
  expect(auth.cookieHeader).toContain("__puus=rotated-via-set-cookie");
});

test("prepareDownloadLink primes cache, rejects folders, and coalesces concurrent 412 refreshes", async () => {
  clearDownloadTargetCache();
  let fileDownloadCalls = 0;
  let flushCalls = 0;
  let sessionWakes = 0;

  const page: CdpPage = {
    url: () => QUARK_HOME_PAGE_URL,
    waitForLoadState: async () => {},
    getCookies: async (): Promise<CdpCookie[]> => [
      {
        name: "__pus",
        value: "pus-ok",
        domain: ".quark.cn",
        path: "/",
        expires: 2_500_000_000,
      },
      {
        name: "__puus",
        value: `puus-${flushCalls}`,
        domain: ".quark.cn",
        path: "/",
        expires: 2_500_000_000,
      },
    ],
    evaluate: async (_fn: unknown, arg?: unknown) => {
      if (!arg) return FALLBACK_QUARK_PC_USER_AGENT;
      const req = arg as { url: string; body?: { fids?: string[] } };
      const u = new URL(req.url);
      if (u.pathname === "/1/clouddrive/file/info") {
        const fid = u.searchParams.get("fid");
        if (fid === "dir-1") {
          return {
            status: 200,
            text: JSON.stringify({
              code: 0,
              data: { fid: "dir-1", file_name: "Movies", pdir_fid: "0", dir: true },
            }),
          };
        }
        return {
          status: 200,
          text: JSON.stringify({
            code: 0,
            data: {
              fid: "file-1",
              file_name: "sample.mp4",
              pdir_fid: "0",
              dir: false,
              size: 8192,
              format_type: "video/mp4",
            },
          }),
        };
      }
      if (u.pathname === "/1/clouddrive/auth/pc/flush") {
        flushCalls++;
        return { status: 200, text: JSON.stringify({ code: 0, data: {} }) };
      }
      if (u.pathname === "/1/clouddrive/file/download") {
        fileDownloadCalls++;
        return {
          status: 200,
          text: JSON.stringify({
            code: 0,
            data: [
              {
                fid: "file-1",
                file_name: "sample.mp4",
                size: 8192,
                md5: "md5-1",
                download_url: `https://dl-pc-zb.drive.quark.cn/sample.mp4?v=${fileDownloadCalls}`,
              },
            ],
          }),
        };
      }
      throw new Error(`unexpected URL: ${req.url}`);
    },
    bringToFront: async () => {},
    waitForFunction: async () => {
      throw new Error("unused");
    },
    mouse: { click: async () => {} },
    on: () => {},
  };

  setBrowser({
    isConnected: () => true,
    contexts: () => [{ pages: () => [page], on: () => {}, waitForEvent: async () => page }],
    once: () => {},
    close: async () => {},
  } as CdpBrowser);

  try {
    await expect(prepareDownloadLink({ fid: "dir-1" })).rejects.toThrow(
      QuarkInputError,
    );

    const link = await prepareDownloadLink({
      fid: "file-1",
      ttlSeconds: 600,
      inline: true,
    });
    expect(link.path).toStartWith("/dl/");
    expect(link.path).toEndWith("/sample.mp4");
    expect(link.disposition).toBe("inline");
    expect(fileDownloadCalls).toBe(1);

    // Simulating Wine sleeping (`setBrowser(null)`): warm cache serves without waking Wine!
    setBrowser(null);
    const cachedTarget = await resolveStreamDownloadTarget("file-1", {
      withSession: async () => {
        sessionWakes++;
        throw new Error("should not wake Wine on warm cache hit");
      },
    });
    expect(sessionWakes).toBe(0);
    expect(cachedTarget.downloadUrl).toContain("?v=1");

    // Now re-attach browser and fire 6 concurrent `forceRefresh: true` calls (simulating 6 aria2c
    // Range threads hitting 412 simultaneously): single-flight wakes and refreshes ONLY ONCE!
    setBrowser({
      isConnected: () => true,
      contexts: () => [{ pages: () => [page], on: () => {}, waitForEvent: async () => page }],
      once: () => {},
      close: async () => {},
    } as CdpBrowser);

    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        resolveStreamDownloadTarget("file-1", {
          forceRefresh: true,
          withSession: async (run) => {
            sessionWakes++;
            await Bun.sleep(10);
            return await run();
          },
        })
      ),
    );
    expect(sessionWakes).toBe(1);
    expect(flushCalls).toBe(1);
    expect(fileDownloadCalls).toBe(2);
    for (const item of results) {
      expect(item.downloadUrl).toContain("?v=2");
      expect(item.cookieHeader).toContain("__puus=puus-1");
    }
  } finally {
    setBrowser(null);
    clearDownloadTargetCache();
  }
});
