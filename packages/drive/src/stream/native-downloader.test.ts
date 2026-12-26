import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeHeadlessDownloader } from "./native-downloader.ts";
import { cookieStore } from "../store/cookie-store.ts";
import { kvStore } from "../store/kv.ts";

function parseRange(header: string | null, total: number): { start: number; end: number } | null {
  if (!header) return null;
  const match = /^bytes=(\d+)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
    return null;
  }
  return { start, end };
}

function makePayload(size: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(size));
  for (let i = 0; i < size; i++) {
    buf[i] = (i * 31 + 17) & 0xff;
  }
  return buf;
}

function makeTransport(fileName: string, size: number) {
  return async () => ({
    status: 200,
    text: JSON.stringify({
      code: 0,
      data: [
        {
          fid: "fid-1",
          file_name: fileName,
          size,
          download_url: `https://dl-pc-zb.drive.quark.cn/file/${fileName}`,
        },
      ],
    }),
  });
}

test("NativeHeadlessDownloader downloads a file across 302 redirect and recovers from 412", async () => {
  await cookieStore.clear();
  await cookieStore.setFromHeader("__pus=abc; __puus=old");

  const dir = mkdtempSync(join(tmpdir(), "quark-hl-dl-"));
  let cdnCalls = 0;
  try {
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

    const dl = new NativeHeadlessDownloader({
      transport: makeTransport("hello.txt", 11),
      fetchImpl: mockFetch,
      disablePersistence: true,
    });
    const started = dl.start({
      fid: "fid-1",
      name: "hello.txt",
      dir: false,
      sizeBytes: 11,
      unixDir: dir,
    });
    await dl.waitForIdle();

    const queue = dl.list(started.taskId);
    expect(queue.tasks[0]?.status).toBe("finish");
    expect(readFileSync(join(dir, "hello.txt"), "utf8")).toBe("hello world");
    expect(cdnCalls).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await cookieStore.clear();
  }
});

test("NativeHeadlessDownloader downloads concurrently with HTTP Range chunks and reassembles byte-exact output", async () => {
  await cookieStore.clear();
  await cookieStore.setFromHeader("__pus=abc; __puus=ok");

  const payload = makePayload(256 * 1024 + 123);
  const dir = mkdtempSync(join(tmpdir(), "quark-hl-mp-"));
  let inFlight = 0;
  let maxInFlight = 0;
  let flushCalls = 0;
  let refreshedOnce = false;

  try {
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/auth/pc/flush")) {
        flushCalls += 1;
        return new Response("{}", {
          status: 200,
          headers: { "set-cookie": "__puus=rotated; Path=/; HttpOnly" },
        });
      }
      const range = parseRange(new Headers(init?.headers).get("range"), payload.byteLength);
      if (!range) return new Response(payload, { status: 200 });

      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await Bun.sleep(15);
        // Simulate a single expired auth hit to verify shared refresher dedupes.
        if (!refreshedOnce && range.start === 0) {
          refreshedOnce = true;
          return new Response("expired", { status: 412 });
        }
        const slice = payload.subarray(range.start, range.end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            "content-range": `bytes ${range.start}-${range.end}/${payload.byteLength}`,
          },
        });
      } finally {
        inFlight -= 1;
      }
    }) as unknown as typeof fetch;

    const dl = new NativeHeadlessDownloader({
      transport: makeTransport("movie.bin", payload.byteLength),
      fetchImpl: mockFetch,
      concurrency: 4,
      chunkSizeBytes: 32 * 1024,
      minMultipartBytes: 32 * 1024,
      retryBaseDelayMs: 0,
      disablePersistence: true,
    });

    const started = dl.start({
      fid: "fid-1",
      name: "movie.bin",
      dir: false,
      sizeBytes: payload.byteLength,
      unixDir: dir,
    });
    await dl.waitForIdle();

    const task = dl.list(started.taskId).tasks[0]!;
    expect(task.status).toBe("finish");
    expect(task.progressPercent).toBe(100);
    expect(task.transferredBytes).toBe(payload.byteLength);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(flushCalls).toBe(1);

    const disk = new Uint8Array(readFileSync(join(dir, "movie.bin")));
    expect(Buffer.compare(disk, payload)).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await cookieStore.clear();
  }
});

test("NativeHeadlessDownloader falls back cleanly to single-stream when CDN ignores Range", async () => {
  await cookieStore.clear();
  await cookieStore.setFromHeader("__pus=abc; __puus=ok");

  const payload = makePayload(96 * 1024);
  const dir = mkdtempSync(join(tmpdir(), "quark-hl-fallback-"));
  let calls = 0;

  try {
    const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      const range = parseRange(new Headers(init?.headers).get("range"), payload.byteLength);
      // Always respond with 200 (ignoring Range).
      if (range && range.start > 0) {
        return new Response(payload, { status: 200 });
      }
      return new Response(payload, { status: 200 });
    }) as unknown as typeof fetch;

    const dl = new NativeHeadlessDownloader({
      transport: makeTransport("fallback.bin", payload.byteLength),
      fetchImpl: mockFetch,
      concurrency: 4,
      chunkSizeBytes: 32 * 1024,
      minMultipartBytes: 32 * 1024,
      retryBaseDelayMs: 0,
      disablePersistence: true,
    });

    const started = dl.start({
      fid: "fid-1",
      name: "fallback.bin",
      dir: false,
      sizeBytes: payload.byteLength,
      unixDir: dir,
    });
    await dl.waitForIdle();

    const task = dl.list(started.taskId).tasks[0]!;
    expect(task.status).toBe("finish");
    expect(task.transferredBytes).toBe(payload.byteLength);
    expect(calls).toBeGreaterThanOrEqual(2);
    const disk = new Uint8Array(readFileSync(join(dir, "fallback.bin")));
    expect(Buffer.compare(disk, payload)).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await cookieStore.clear();
  }
});

test("NativeHeadlessDownloader persists chunk progress across restart and cancels cleanly", async () => {
  await kvStore.open();
  await kvStore.deleteSetting("headless.downloads");
  await cookieStore.clear();
  await cookieStore.setFromHeader("__pus=abc; __puus=ok");

  const chunkSize = 16 * 1024;
  const payload = makePayload(chunkSize * 4);
  const dir = mkdtempSync(join(tmpdir(), "quark-hl-persist-"));
  const seenStarts: number[] = [];
  let releaseChunkGate: (() => void) | undefined;
  let chunkGateArmed = true;

  try {
    const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = parseRange(new Headers(init?.headers).get("range"), payload.byteLength);
      if (!range) return new Response(payload, { status: 200 });
      seenStarts.push(range.start);
      const slice = payload.subarray(range.start, range.end + 1);
      const signal = init?.signal ?? undefined;

      if (chunkGateArmed && range.start >= chunkSize * 2) {
        const half = Math.floor(slice.byteLength / 2);
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(slice.subarray(0, half));
            const onAbort = () => {
              try {
                controller.error(new DOMException("Aborted", "AbortError"));
              } catch {
                // already closed
              }
            };
            if (signal?.aborted) {
              onAbort();
              return;
            }
            signal?.addEventListener("abort", onAbort, { once: true });
            const prevRelease = releaseChunkGate;
            releaseChunkGate = () => {
              signal?.removeEventListener("abort", onAbort);
              prevRelease?.();
              try {
                controller.enqueue(slice.subarray(half));
                controller.close();
              } catch {
                // aborted
              }
            };
          },
        });
        return new Response(body, {
          status: 206,
          headers: {
            "content-range": `bytes ${range.start}-${range.end}/${payload.byteLength}`,
          },
        });
      }

      return new Response(slice, {
        status: 206,
        headers: {
          "content-range": `bytes ${range.start}-${range.end}/${payload.byteLength}`,
        },
      });
    }) as unknown as typeof fetch;

    const dl1 = new NativeHeadlessDownloader({
      transport: makeTransport("resume.bin", payload.byteLength),
      fetchImpl: mockFetch,
      concurrency: 2,
      chunkSizeBytes: chunkSize,
      minMultipartBytes: chunkSize,
      persistIntervalMs: 0,
      retryBaseDelayMs: 0,
    });

    const started = dl1.start({
      fid: "fid-1",
      name: "resume.bin",
      dir: false,
      sizeBytes: payload.byteLength,
      unixDir: dir,
    });

    // Wait until the first two chunks complete and the gated chunk has flushed half.
    const waitDeadline = Date.now() + 2_000;
    while (
      Date.now() < waitDeadline &&
      (dl1.list(started.taskId).tasks[0]?.transferredBytes ?? 0) < chunkSize * 2 + 1
    ) {
      await Bun.sleep(10);
    }

    await dl1.control([started.taskId], "pause");
    const paused = dl1.list(started.taskId).tasks[0]!;
    expect(paused.status).toBe("pause");
    expect(paused.transferredBytes).toBeGreaterThan(chunkSize * 2);
    expect(paused.transferredBytes).toBeLessThan(payload.byteLength);

    // Simulate a restart by constructing a brand-new instance reading SQLite.
    chunkGateArmed = false;
    (releaseChunkGate as (() => void) | undefined)?.();
    seenStarts.length = 0;

    const dl2 = new NativeHeadlessDownloader({
      transport: makeTransport("resume.bin", payload.byteLength),
      fetchImpl: mockFetch,
      concurrency: 2,
      chunkSizeBytes: chunkSize,
      minMultipartBytes: chunkSize,
      persistIntervalMs: 0,
      retryBaseDelayMs: 0,
    });
    await dl2.load();

    const restored = dl2.list(started.taskId).tasks[0]!;
    expect(restored.status).toBe("pause");
    expect(restored.transferredBytes).toBe(paused.transferredBytes);

    await dl2.control([started.taskId], "resume");
    await dl2.waitForIdle();

    // Already-finished chunks 0 and 1 must not be requested again.
    expect(seenStarts.every((s) => s >= chunkSize * 2)).toBe(true);
    const finished = dl2.list(started.taskId).tasks[0]!;
    expect(finished.status).toBe("finish");
    expect(finished.transferredBytes).toBe(payload.byteLength);
    const disk = new Uint8Array(readFileSync(join(dir, "resume.bin")));
    expect(Buffer.compare(disk, payload)).toBe(0);

    // Verify cancel removes partial files and deletes persisted state.
    const cancelMock = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(1024));
          signal?.addEventListener("abort", () => {
            controller.error(new DOMException("Aborted", "AbortError"));
          }, { once: true });
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;

    const dl3 = new NativeHeadlessDownloader({
      transport: makeTransport("cancel.bin", 4096),
      fetchImpl: cancelMock,
      concurrency: 1,
      persistIntervalMs: 0,
    });
    const toCancel = dl3.start({
      fid: "fid-1",
      name: "cancel.bin",
      dir: false,
      sizeBytes: 4096,
      unixDir: dir,
    });
    const partialPath = join(dir, "cancel.bin.qkdownloading");
    const cancelDeadline = Date.now() + 2_000;
    while (Date.now() < cancelDeadline && !existsSync(partialPath)) {
      await Bun.sleep(10);
    }
    const cancelled = await dl3.control([toCancel.taskId], "cancel");
    expect(cancelled.success).toBe(true);
    expect(cancelled.removedPartials).toEqual([partialPath]);
    expect(existsSync(partialPath)).toBe(false);
    expect(dl3.list(toCancel.taskId).tasks).toHaveLength(0);
  } finally {
    (releaseChunkGate as (() => void) | undefined)?.();
    rmSync(dir, { recursive: true, force: true });
    await kvStore.deleteSetting("headless.downloads");
    await cookieStore.clear();
  }
});
