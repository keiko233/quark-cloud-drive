import { expect, test } from "bun:test";
import {
  clearDownloadTargetCache,
  setCachedDownloadTarget,
  signDownloadToken,
} from "@quark/drive";
import { handleDownloadStreamRequest } from "./download-proxy.ts";

const TEST_SECRET = "a".repeat(64);

test("streams 206 Partial Content across cross-domain CDN redirects while preserving Cookie, UA, Referer, and Range", async () => {
  clearDownloadTargetCache();
  let disabledTimeoutCalls = 0;
  const seenCalls: Array<{ url: string; method: string; headers: Headers }> = [];

  setCachedDownloadTarget({
    fid: "fid-video",
    name: "星际穿越 4K.mkv",
    sizeBytes: 100,
    md5: "deadbeef",
    formatType: "video/x-matroska",
    downloadUrl: "https://dl-pc-zb.drive.quark.cn/entry?auth_key=1",
    cookieHeader: "__pus=p1; __puus=u1",
    userAgent: "Mozilla/5.0 quark-cloud-drive/3.2.6 Electron/18.3.5",
    cachedAt: 1_800_000_000_000,
    urlExpiresAt: 1_800_002_000_000,
  });

  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    seenCalls.push({ url, method: init?.method ?? "GET", headers });

    if (url.includes("dl-pc-zb.drive.quark.cn")) {
      return new Response(null, {
        status: 302,
        headers: { Location: "https://cdn-edge-node.alicdn.com/chunk.bin" },
      });
    }

    expect(headers.get("cookie")).toBe("__pus=p1; __puus=u1");
    expect(headers.get("user-agent")).toContain("quark-cloud-drive/3.2.6");
    expect(headers.get("referer")).toBe("https://pan.quark.cn/");
    expect(headers.get("range")).toBe("bytes=10-19");

    return new Response("0123456789", {
      status: 206,
      headers: {
        "Content-Type": "video/x-matroska",
        "Content-Range": "bytes 10-19/100",
        "Content-Length": "10",
        ETag: '"etag-1"',
      },
    });
  }) as unknown as typeof fetch;

  const token = signDownloadToken(
    { fid: "fid-video", exp: 1_800_003_600, disp: "attachment" },
    TEST_SECRET,
  );

  try {
    const resp = await handleDownloadStreamRequest(
      new Request(`http://localhost:3000/dl/${token}/video.mkv?inline=1`, {
        headers: { Range: "bytes=10-19" },
      }),
      token,
      {
        secret: TEST_SECRET,
        nowMs: 1_800_000_000_000,
        fetchImpl: fakeFetch,
        disableIdleTimeout: () => {
          disabledTimeoutCalls++;
        },
        withSession: async () => {
          throw new Error("must not wake Wine when target is cached");
        },
      },
    );

    expect(disabledTimeoutCalls).toBe(1);
    expect(seenCalls.length).toBe(2);
    expect(resp.status).toBe(206);
    expect(resp.headers.get("content-range")).toBe("bytes 10-19/100");
    expect(resp.headers.get("content-length")).toBe("10");
    expect(resp.headers.get("accept-ranges")).toBe("bytes");
    expect(resp.headers.get("content-disposition")).toContain("inline;");
    expect(resp.headers.get("content-disposition")).toContain(
      "%E6%98%9F%E9%99%85%E7%A9%BF%E8%B6%8A%204K.mkv",
    );
    expect(await resp.text()).toBe("0123456789");
  } finally {
    clearDownloadTargetCache();
  }
});

test("transparently refreshes session on upstream 412 and strips conflicting Transfer-Encoding + Content-Length", async () => {
  clearDownloadTargetCache();
  let wakes = 0;

  setCachedDownloadTarget({
    fid: "fid-doc",
    name: "report.pdf",
    sizeBytes: 5,
    md5: null,
    formatType: "application/pdf",
    downloadUrl: "https://dl-pc-zb.drive.quark.cn/stale",
    cookieHeader: "__puus=expired",
    userAgent: "quark-cloud-drive/3.2.6",
    cachedAt: 1_800_000_000_000,
    urlExpiresAt: 1_800_002_000_000,
  });

  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.endsWith("/stale") || headers.get("cookie") === "__puus=expired") {
      return new Response("Precondition Failed", { status: 412 });
    }
    return new Response("HELLO", {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Transfer-Encoding": "chunked",
        "Content-Length": "5",
      },
    });
  }) as unknown as typeof fetch;

  const token = signDownloadToken(
    { fid: "fid-doc", exp: 1_800_003_600, disp: "attachment" },
    TEST_SECRET,
  );

  try {
    const resp = await handleDownloadStreamRequest(
      new Request(`http://localhost:3000/dl/${token}/report.pdf`),
      token,
      {
        secret: TEST_SECRET,
        nowMs: 1_800_000_000_000,
        fetchImpl: fakeFetch,
        withSession: async () => {
          wakes++;
          const refreshed = {
            fid: "fid-doc",
            name: "report.pdf",
            sizeBytes: 5,
            md5: null,
            formatType: "application/pdf",
            downloadUrl: "https://dl-pc-zb.drive.quark.cn/fresh",
            cookieHeader: "__puus=fresh-cookie",
            userAgent: "quark-cloud-drive/3.2.6",
            cachedAt: 1_800_000_001_000,
            urlExpiresAt: 1_800_002_701_000,
          };
          setCachedDownloadTarget(refreshed);
          return refreshed as never;
        },
      },
    );

    expect(wakes).toBe(1);
    expect(resp.status).toBe(200);
    // Transfer-Encoding is stripped and conflicting Content-Length is omitted (bun#47075).
    expect(resp.headers.get("transfer-encoding")).toBeNull();
    expect(resp.headers.get("content-length")).toBeNull();
    expect(await resp.text()).toBe("HELLO");
  } finally {
    clearDownloadTargetCache();
  }
});

test("rejects expired or tampered tokens with 403 and supports HEAD without body", async () => {
  clearDownloadTargetCache();
  const expired = signDownloadToken(
    { fid: "fid-1", exp: 1_000 },
    TEST_SECRET,
  );
  const denied = await handleDownloadStreamRequest(
    new Request(`http://localhost:3000/dl/${expired}/a.bin`),
    expired,
    { secret: TEST_SECRET, nowMs: 2_000_000 },
  );
  expect(denied.status).toBe(403);

  setCachedDownloadTarget({
    fid: "fid-1",
    name: "a.bin",
    sizeBytes: 42,
    md5: null,
    formatType: "application/octet-stream",
    downloadUrl: "https://dl-pc-zb.drive.quark.cn/a.bin",
    cookieHeader: "__puus=ok",
    userAgent: "quark-cloud-drive/3.2.6",
    cachedAt: 1_800_000_000_000,
    urlExpiresAt: 1_800_002_000_000,
  });

  const valid = signDownloadToken(
    { fid: "fid-1", exp: 1_800_003_600 },
    TEST_SECRET,
  );
  try {
    const headResp = await handleDownloadStreamRequest(
      new Request(`http://localhost:3000/dl/${valid}/a.bin`, { method: "HEAD" }),
      valid,
      {
        secret: TEST_SECRET,
        nowMs: 1_800_000_000_000,
        fetchImpl: (async () =>
          new Response("SHOULD_NOT_SEND", {
            status: 200,
            headers: { "Content-Length": "42" },
          })) as unknown as typeof fetch,
      },
    );
    expect(headResp.status).toBe(200);
    expect(headResp.headers.get("content-length")).toBe("42");
    expect(await headResp.text()).toBe("");
  } finally {
    clearDownloadTargetCache();
  }
});
