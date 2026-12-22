import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeHeadlessDownloader } from "./native-downloader.ts";
import { cookieStore } from "../store/cookie-store.ts";

test("NativeHeadlessDownloader downloads a file across 302 redirect and recovers from 412", async () => {
  await cookieStore.clear();
  await cookieStore.setFromHeader("__pus=abc; __puus=old");

  const dir = mkdtempSync(join(tmpdir(), "quark-hl-dl-"));
  let cdnCalls = 0;
  try {
    const transport = async () => ({
      status: 200,
      text: JSON.stringify({
        code: 0,
        data: [
          {
            fid: "fid-1",
            file_name: "hello.txt",
            size: 11,
            download_url: "https://dl-pc-zb.drive.quark.cn/file/hello.txt",
          },
        ],
      }),
    });

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/auth/pc/flush")) {
        return new Response("{}", {
          status: 200,
          headers: { "set-cookie": "__puus=fresh; Path=/; HttpOnly" },
        });
      }
      if (url.includes("dl-pc-zb.drive.quark.cn")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://cdn-edge.quark.cn/hello.txt" },
        });
      }
      cdnCalls += 1;
      if (cdnCalls === 1) {
        return new Response("expired", { status: 412 });
      }
      return new Response("hello world", { status: 200 });
    }) as unknown as typeof fetch;

    const dl = new NativeHeadlessDownloader({ transport, fetchImpl: mockFetch });
    const started = dl.start({
      fid: "fid-1",
      name: "hello.txt",
      dir: false,
      sizeBytes: 11,
      unixDir: dir,
    });

    // Wait for completion
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && dl.hasActive()) {
      await Bun.sleep(20);
    }

    const queue = dl.list(started.taskId);
    expect(queue.tasks[0]?.status).toBe("finish");
    expect(readFileSync(join(dir, "hello.txt"), "utf8")).toBe("hello world");
    expect(cdnCalls).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await cookieStore.clear();
  }
});
