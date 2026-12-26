// Pure-Bun local download engine for `QUARK_MODE=headless`.
//
// Downloads single files or recursive folders directly to the configured Unix
// destination via Quark's CDN using authenticated PC headers, cross-domain 302
// redirect auth preservation, transparent 412/403 `__puus` + URL recovery,
// concurrent HTTP Range chunk workers with positional `pwrite`, fallback to
// single-stream when the server ignores Range, and debounced SQLite task/chunk
// persistence so pause/resume and container restarts keep exact progress.

import { mkdir, open, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  QuarkDownloadControlResult,
  QuarkDownloadOperation,
  QuarkDownloadQueue,
  QuarkDownloadStatus,
  QuarkDownloadTask,
} from "@quark/contract/schemas";
import { QUARK_LOCAL_DOWNLOAD_STATUS_CODES } from "@quark/contract/schemas";
import { log, QUARK_HEADLESS_CONCURRENCY } from "@quark/config";
import { QUARK_PARTIAL_DOWNLOAD_SUFFIX } from "../browser/download-engine.ts";
import { fetchQuarkFileDownload } from "../api/download-api.ts";
import { listQuarkFolder } from "../api/file-list-api.ts";
import type { QuarkTransport } from "../api/http.ts";
import { createDirectQuarkTransport, flushDirectPuus } from "../api/direct-transport.ts";
import { cookieStore } from "../store/cookie-store.ts";
import { kvStore } from "../store/kv.ts";

const PERSIST_KEY = "headless.downloads";
const MAX_REDIRECT_HOPS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_CHUNK_SIZE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MIN_MULTIPART_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 300;
const DEFAULT_PERSIST_INTERVAL_MS = 2_000;
const MAX_PERSISTED_TERMINAL_TASKS = 100;
const MAX_CHUNKS_PER_FILE = 2_048;
const ONE_MIB = 1024 * 1024;

interface ChunkState {
  start: number;
  end: number;
  downloaded: number;
}

interface PlannedFile {
  fid: string;
  destPath: string;
  partialPath: string;
  sizeBytes: number;
  done: boolean;
  chunks?: ChunkState[];
  singleDownloaded?: number;
}

interface NativeTaskEntry {
  taskId: string;
  fid: string;
  name: string;
  dir: boolean;
  destRoot: string;
  status: QuarkDownloadStatus;
  statusCode: number;
  sizeBytes: number | null;
  transferredBytes: number;
  speedBytesPerSec: number;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  files: PlannedFile[];
  controller: AbortController | null;
}

interface PersistedTask {
  taskId: string;
  fid: string;
  name: string;
  dir: boolean;
  destRoot: string;
  status: QuarkDownloadStatus;
  sizeBytes: number | null;
  transferredBytes: number;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  files: PlannedFile[];
}

interface SpeedTracker {
  lastSampleAt: number;
  sampleBytes: number;
}

interface UrlRefresher {
  getUrl(): string;
  getGeneration(): number;
  refresh(failedGeneration: number): Promise<string>;
}

export interface NativeDownloadStartSpec {
  fid: string;
  name: string;
  dir: boolean;
  sizeBytes: number | null;
  unixDir: string;
}

export interface NativeDownloaderOptions {
  transport?: QuarkTransport;
  fetchImpl?: typeof fetch;
  concurrency?: number;
  chunkSizeBytes?: number;
  minMultipartBytes?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  persistIntervalMs?: number;
  disablePersistence?: boolean;
}

function statusCodeFor(status: QuarkDownloadStatus): number {
  switch (status) {
    case "error":
      return -1;
    case "new":
      return QUARK_LOCAL_DOWNLOAD_STATUS_CODES.new;
    case "init":
      return QUARK_LOCAL_DOWNLOAD_STATUS_CODES.init;
    case "ready":
      return QUARK_LOCAL_DOWNLOAD_STATUS_CODES.ready;
    case "running":
      return QUARK_LOCAL_DOWNLOAD_STATUS_CODES.running;
    case "pause":
      return QUARK_LOCAL_DOWNLOAD_STATUS_CODES.pause;
    case "cancel":
      return QUARK_LOCAL_DOWNLOAD_STATUS_CODES.cancel;
    case "finish":
      return QUARK_LOCAL_DOWNLOAD_STATUS_CODES.finish;
    default:
      return QUARK_LOCAL_DOWNLOAD_STATUS_CODES.new;
  }
}

function isActiveStatus(status: QuarkDownloadStatus): boolean {
  return (
    status === "running" ||
    status === "init" ||
    status === "ready" ||
    status === "new"
  );
}

function sanitizeSegment(name: string): string {
  return name.replace(/[\\/\0]/g, "_").trim() || "download";
}

function clampConcurrency(value: number): number {
  if (!Number.isFinite(value)) return QUARK_HEADLESS_CONCURRENCY;
  return Math.min(16, Math.max(1, Math.trunc(value)));
}

function planChunks(
  sizeBytes: number,
  baseChunkSize: number,
  concurrency = 1,
): ChunkState[] {
  const scaled = sizeBytes > baseChunkSize * MAX_CHUNKS_PER_FILE
    ? Math.ceil(sizeBytes / MAX_CHUNKS_PER_FILE / ONE_MIB) * ONE_MIB
    : baseChunkSize;
  const target = concurrency > 1 && sizeBytes < baseChunkSize * concurrency
    ? Math.ceil(sizeBytes / concurrency)
    : scaled;
  const chunkSize = Math.max(1, target);
  const chunks: ChunkState[] = [];
  for (let start = 0; start < sizeBytes; start += chunkSize) {
    const end = Math.min(sizeBytes - 1, start + chunkSize - 1);
    chunks.push({ start, end, downloaded: 0 });
  }
  return chunks;
}

function fileTransferredBytes(file: PlannedFile): number {
  if (file.done) return Math.max(0, file.sizeBytes);
  if (file.chunks) {
    let sum = 0;
    for (const chunk of file.chunks) sum += Math.max(0, chunk.downloaded);
    return sum;
  }
  return Math.max(0, file.singleDownloaded ?? 0);
}

function recomputeTransferredBytes(entry: NativeTaskEntry): void {
  if (entry.files.length === 0) return;
  let total = 0;
  for (const file of entry.files) {
    total += fileTransferredBytes(file);
  }
  entry.transferredBytes = total;
}

function chunksCoverFile(chunks: readonly ChunkState[], sizeBytes: number): boolean {
  if (chunks.length === 0 || sizeBytes <= 0) return false;
  let expectedStart = 0;
  for (const chunk of chunks) {
    if (
      !Number.isInteger(chunk.start) ||
      !Number.isInteger(chunk.end) ||
      !Number.isInteger(chunk.downloaded) ||
      chunk.start !== expectedStart ||
      chunk.end < chunk.start ||
      chunk.downloaded < 0 ||
      chunk.downloaded > chunk.end - chunk.start + 1
    ) {
      return false;
    }
    expectedStart = chunk.end + 1;
  }
  return expectedStart === sizeBytes;
}

async function writeAll(
  handle: FileHandle,
  buffer: Uint8Array,
  position: number,
): Promise<void> {
  let offset = 0;
  while (offset < buffer.byteLength) {
    const { bytesWritten } = await handle.write(
      buffer,
      offset,
      buffer.byteLength - offset,
      position + offset,
    );
    if (bytesWritten <= 0) {
      throw new Error("Short write to partial download file");
    }
    offset += bytesWritten;
  }
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function combineSignals(
  parent: AbortSignal | undefined,
  child: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  if (!parent) return { signal: child, cleanup: () => {} };
  const combined = new AbortController();
  const abortFromParent = () => combined.abort(parent.reason);
  const abortFromChild = () => combined.abort(child.reason);
  if (parent.aborted) {
    combined.abort(parent.reason);
    return { signal: combined.signal, cleanup: () => {} };
  }
  if (child.aborted) {
    combined.abort(child.reason);
    return { signal: combined.signal, cleanup: () => {} };
  }
  parent.addEventListener("abort", abortFromParent, { once: true });
  child.addEventListener("abort", abortFromChild, { once: true });
  return {
    signal: combined.signal,
    cleanup: () => {
      parent.removeEventListener("abort", abortFromParent);
      child.removeEventListener("abort", abortFromChild);
    },
  };
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  return false;
}

export class NativeHeadlessDownloader {
  private readonly tasks = new Map<string, NativeTaskEntry>();
  private readonly activeRuns = new Map<string, Promise<void>>();
  private readonly transportOverride?: QuarkTransport;
  private readonly fetchImpl: typeof fetch;
  private readonly concurrency: number;
  private readonly chunkSizeBytes: number;
  private readonly minMultipartBytes: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly persistIntervalMs: number;
  private readonly disablePersistence: boolean;

  private loaded = false;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(options: NativeDownloaderOptions = {}) {
    this.transportOverride = options.transport;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.concurrency = clampConcurrency(
      options.concurrency ?? QUARK_HEADLESS_CONCURRENCY,
    );
    this.chunkSizeBytes = Math.max(
      1,
      Math.trunc(options.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE_BYTES),
    );
    this.minMultipartBytes = Math.max(
      1,
      Math.trunc(options.minMultipartBytes ?? DEFAULT_MIN_MULTIPART_BYTES),
    );
    this.maxRetries = Math.max(0, Math.trunc(options.maxRetries ?? DEFAULT_MAX_RETRIES));
    this.retryBaseDelayMs = Math.max(
      0,
      Math.trunc(options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS),
    );
    this.persistIntervalMs = Math.max(
      0,
      Math.trunc(options.persistIntervalMs ?? DEFAULT_PERSIST_INTERVAL_MS),
    );
    this.disablePersistence = options.disablePersistence ?? false;
  }

  private getTransport(): QuarkTransport {
    return this.transportOverride ??
      createDirectQuarkTransport({ fetchImpl: this.fetchImpl });
  }

  /**
   * Restore persisted tasks from SQLite. Any task that was still active when
   * the process exited comes back as `pause` with its saved chunk offsets so
   * `resume` continues without re-downloading completed ranges.
   */
  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (this.disablePersistence) return;

    try {
      const saved = await kvStore.getSetting<PersistedTask[]>(PERSIST_KEY);
      if (!Array.isArray(saved)) return;
      for (const raw of saved) {
        if (!raw || typeof raw.taskId !== "string" || !raw.taskId) continue;
        if (this.tasks.has(raw.taskId)) continue;
        const status: QuarkDownloadStatus = isActiveStatus(raw.status)
          ? "pause"
          : raw.status;
        const entry: NativeTaskEntry = {
          taskId: raw.taskId,
          fid: raw.fid,
          name: raw.name,
          dir: Boolean(raw.dir),
          destRoot: raw.destRoot,
          status,
          statusCode: statusCodeFor(status),
          sizeBytes: raw.sizeBytes ?? null,
          transferredBytes: Math.max(0, raw.transferredBytes ?? 0),
          speedBytesPerSec: 0,
          error: raw.error ?? null,
          createdAt: raw.createdAt ?? Date.now(),
          updatedAt: raw.updatedAt ?? Date.now(),
          finishedAt: raw.finishedAt ?? null,
          files: Array.isArray(raw.files)
            ? raw.files.map((file) => ({
              ...file,
              chunks: file.chunks?.map((chunk) => ({ ...chunk })),
            }))
            : [],
          controller: null,
        };
        if (entry.files.length > 0) {
          recomputeTransferredBytes(entry);
        }
        this.tasks.set(entry.taskId, entry);
      }
    } catch {
      // kvStore may not be open in unit tests
    }
  }

  start(spec: NativeDownloadStartSpec): QuarkDownloadTask {
    const now = Date.now();
    const taskId = `hl-${randomUUID().slice(0, 12)}`;
    const safeName = sanitizeSegment(spec.name);
    const destRoot = join(spec.unixDir, safeName);
    const entry: NativeTaskEntry = {
      taskId,
      fid: spec.fid,
      name: spec.name,
      dir: spec.dir,
      destRoot,
      status: "running",
      statusCode: statusCodeFor("running"),
      sizeBytes: spec.sizeBytes,
      transferredBytes: 0,
      speedBytesPerSec: 0,
      error: null,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
      files: [],
      controller: new AbortController(),
    };
    this.tasks.set(taskId, entry);
    void this.flushPersist();
    this.launchRun(entry);
    return this.project(entry);
  }

  list(taskId?: string): QuarkDownloadQueue {
    const tasks: QuarkDownloadTask[] = [];
    for (const entry of this.tasks.values()) {
      if (taskId !== undefined && entry.taskId !== taskId) continue;
      tasks.push(this.project(entry));
    }
    return {
      tasks,
      counts: {
        total: tasks.length,
        running: tasks.filter((t) => t.status === "running").length,
        paused: tasks.filter((t) => t.status === "pause").length,
        finished: tasks.filter((t) => t.status === "finish").length,
        failed: tasks.filter((t) => t.status === "error").length,
      },
    };
  }

  hasActive(): boolean {
    for (const entry of this.tasks.values()) {
      if (isActiveStatus(entry.status)) return true;
    }
    return false;
  }

  /** Wait until all currently running task loops settle (useful in tests/shutdown). */
  async waitForIdle(): Promise<void> {
    while (this.activeRuns.size > 0) {
      await Promise.allSettled([...this.activeRuns.values()]);
    }
    await this.persistChain;
  }

  async control(
    taskIds: readonly string[],
    operation: QuarkDownloadOperation,
  ): Promise<QuarkDownloadControlResult> {
    const applied: string[] = [];
    const removedPartials: string[] = [];

    for (const id of taskIds) {
      const entry = this.tasks.get(id);
      if (!entry) continue;

      if (operation === "pause") {
        if (isActiveStatus(entry.status)) {
          entry.status = "pause";
          entry.statusCode = statusCodeFor("pause");
          entry.speedBytesPerSec = 0;
          entry.updatedAt = Date.now();
          entry.controller?.abort();
          entry.controller = null;
          await this.waitForRun(id);
          await this.flushPersist();
          applied.push(id);
        }
      } else if (operation === "resume") {
        if (entry.status === "pause" || entry.status === "error") {
          await this.waitForRun(id);
          entry.status = "running";
          entry.statusCode = statusCodeFor("running");
          entry.error = null;
          entry.updatedAt = Date.now();
          entry.controller = new AbortController();
          await this.flushPersist();
          this.launchRun(entry);
          applied.push(id);
        }
      } else if (operation === "cancel") {
        entry.status = "cancel";
        entry.statusCode = statusCodeFor("cancel");
        entry.speedBytesPerSec = 0;
        entry.updatedAt = Date.now();
        entry.controller?.abort();
        entry.controller = null;
        await this.waitForRun(id);
        for (const file of entry.files) {
          if (file.done) continue;
          try {
            await stat(file.partialPath);
            await rm(file.partialPath, { force: true });
            removedPartials.push(file.partialPath);
          } catch {
            // partial not created yet
          }
        }
        this.tasks.delete(id);
        await this.flushPersist();
        applied.push(id);
      }
    }

    return {
      success: applied.length === taskIds.length,
      taskIds: applied,
      operation,
      removedPartials,
    };
  }

  private launchRun(entry: NativeTaskEntry): void {
    const runPromise = this.runTask(entry).finally(() => {
      if (this.activeRuns.get(entry.taskId) === runPromise) {
        this.activeRuns.delete(entry.taskId);
      }
    });
    this.activeRuns.set(entry.taskId, runPromise);
  }

  private async waitForRun(taskId: string): Promise<void> {
    const active = this.activeRuns.get(taskId);
    if (!active) return;
    await active.catch(() => {});
  }

  private project(entry: NativeTaskEntry): QuarkDownloadTask {
    const pct = entry.sizeBytes && entry.sizeBytes > 0
      ? Math.min(100, Math.max(0, (entry.transferredBytes / entry.sizeBytes) * 100))
      : entry.status === "finish"
      ? 100
      : 0;
    return {
      taskId: entry.taskId,
      name: entry.name,
      status: entry.status,
      statusCode: entry.statusCode,
      progressPercent: Math.round(pct * 10) / 10,
      sizeBytes: entry.sizeBytes,
      transferredBytes: entry.transferredBytes,
      speedBytesPerSec: entry.speedBytesPerSec,
      path: entry.destRoot,
      error: entry.error,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      finishedAt: entry.finishedAt,
    };
  }

  private snapshotForPersist(): PersistedTask[] {
    const active: PersistedTask[] = [];
    const terminal: PersistedTask[] = [];
    for (const entry of this.tasks.values()) {
      const snap: PersistedTask = {
        taskId: entry.taskId,
        fid: entry.fid,
        name: entry.name,
        dir: entry.dir,
        destRoot: entry.destRoot,
        status: entry.status,
        sizeBytes: entry.sizeBytes,
        transferredBytes: entry.transferredBytes,
        error: entry.error,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        finishedAt: entry.finishedAt,
        files: entry.files.map((file) => ({
          fid: file.fid,
          destPath: file.destPath,
          partialPath: file.partialPath,
          sizeBytes: file.sizeBytes,
          done: file.done,
          ...(file.done || !file.chunks
            ? {}
            : { chunks: file.chunks.map((chunk) => ({ ...chunk })) }),
          ...(file.done || file.singleDownloaded === undefined
            ? {}
            : { singleDownloaded: file.singleDownloaded }),
        })),
      };
      if (isActiveStatus(entry.status) || entry.status === "pause") {
        active.push(snap);
      } else {
        terminal.push(snap);
      }
    }
    terminal.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return [...active, ...terminal.slice(0, MAX_PERSISTED_TERMINAL_TASKS)];
  }

  private schedulePersist(): void {
    if (this.disablePersistence) return;
    if (this.persistIntervalMs === 0) {
      void this.flushPersist();
      return;
    }
    if (this.persistTimer !== null) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.flushPersist();
    }, this.persistIntervalMs);
  }

  private flushPersist(): Promise<void> {
    if (this.disablePersistence) return Promise.resolve();
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    const payload = this.snapshotForPersist();
    const write = this.persistChain.then(async () => {
      try {
        await kvStore.setSetting(PERSIST_KEY, payload);
      } catch {
        // kvStore may be closed in unit tests
      }
    });
    this.persistChain = write;
    return write;
  }

  private recordBytes(
    entry: NativeTaskEntry,
    speed: SpeedTracker,
    delta: number,
  ): void {
    if (delta <= 0) return;
    entry.transferredBytes += delta;
    speed.sampleBytes += delta;
    const now = Date.now();
    const elapsed = now - speed.lastSampleAt;
    if (elapsed >= 500) {
      entry.speedBytesPerSec = Math.round((speed.sampleBytes * 1000) / elapsed);
      entry.updatedAt = now;
      speed.lastSampleAt = now;
      speed.sampleBytes = 0;
    }
    this.schedulePersist();
  }

  private async planFiles(entry: NativeTaskEntry): Promise<void> {
    if (entry.files.length > 0) return;
    if (!entry.dir) {
      entry.files.push({
        fid: entry.fid,
        destPath: entry.destRoot,
        partialPath: `${entry.destRoot}${QUARK_PARTIAL_DOWNLOAD_SUFFIX}`,
        sizeBytes: entry.sizeBytes ?? 0,
        done: false,
      });
      return;
    }

    const transport = this.getTransport();
    let totalBytes = 0;
    const walk = async (folderFid: string, dirPath: string): Promise<void> => {
      const { items } = await listQuarkFolder(transport, folderFid);
      for (const item of items) {
        const childPath = join(dirPath, sanitizeSegment(item.name));
        if (item.dir) {
          await walk(item.fid, childPath);
        } else {
          const size = item.sizeBytes ?? 0;
          totalBytes += size;
          entry.files.push({
            fid: item.fid,
            destPath: childPath,
            partialPath: `${childPath}${QUARK_PARTIAL_DOWNLOAD_SUFFIX}`,
            sizeBytes: size,
            done: false,
          });
        }
      }
    };
    await walk(entry.fid, entry.destRoot);
    entry.sizeBytes = totalBytes;
  }

  private async runTask(entry: NativeTaskEntry): Promise<void> {
    const signal = entry.controller?.signal;
    const speed: SpeedTracker = { lastSampleAt: Date.now(), sampleBytes: 0 };
    try {
      await this.planFiles(entry);
      await this.flushPersist();
      for (const file of entry.files) {
        if (file.done) continue;
        if (signal?.aborted) {
          recomputeTransferredBytes(entry);
          return;
        }
        await this.downloadFile(entry, file, speed, signal);
        if (signal?.aborted) {
          recomputeTransferredBytes(entry);
          return;
        }
        file.done = true;
        delete file.chunks;
        delete file.singleDownloaded;
        recomputeTransferredBytes(entry);
        entry.updatedAt = Date.now();
        await this.flushPersist();
      }
      if (signal?.aborted) return;
      entry.status = "finish";
      entry.statusCode = statusCodeFor("finish");
      entry.speedBytesPerSec = 0;
      entry.finishedAt = Date.now();
      entry.updatedAt = entry.finishedAt;
      entry.controller = null;
      await this.flushPersist();
    } catch (error) {
      if (
        isAbortError(error, signal) ||
        entry.status === "pause" ||
        entry.status === "cancel"
      ) {
        recomputeTransferredBytes(entry);
        await this.flushPersist();
        return;
      }
      entry.status = "error";
      entry.statusCode = statusCodeFor("error");
      entry.speedBytesPerSec = 0;
      entry.error = error instanceof Error ? error.message : String(error);
      entry.updatedAt = Date.now();
      entry.controller = null;
      recomputeTransferredBytes(entry);
      await this.flushPersist();
      log.warn(`headless download ${entry.taskId} failed: ${entry.error}`);
    }
  }

  private async requestRange(
    url: string,
    rangeHeader: string | null,
    signal?: AbortSignal,
  ): Promise<{ response: Response; finalUrl: string }> {
    let currentUrl = url;
    const cookie = cookieStore.getHeader();
    const userAgent = cookieStore.getUserAgent();

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const headers: Record<string, string> = {
        "user-agent": userAgent,
        referer: "https://pan.quark.cn/",
      };
      if (cookie) headers["cookie"] = cookie;
      if (rangeHeader) headers["range"] = rangeHeader;

      const response = await this.fetchImpl(currentUrl, {
        method: "GET",
        headers,
        redirect: "manual",
        signal,
      });

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location) throw new Error(`Redirect ${response.status} without Location`);
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      return { response, finalUrl: currentUrl };
    }
    throw new Error("Too many CDN redirects");
  }

  private createUrlRefresher(fileFid: string, initialUrl: string): UrlRefresher {
    let currentUrl = initialUrl;
    let generation = 0;
    let inFlight: Promise<string> | null = null;
    const transport = this.getTransport();

    return {
      getUrl: () => currentUrl,
      getGeneration: () => generation,
      refresh: async (failedGeneration: number): Promise<string> => {
        if (generation > failedGeneration) return currentUrl;
        if (!inFlight) {
          inFlight = (async () => {
            try {
              await flushDirectPuus({ fetchImpl: this.fetchImpl });
              const fresh = await fetchQuarkFileDownload(transport, fileFid);
              currentUrl = fresh.downloadUrl;
              generation += 1;
              return currentUrl;
            } finally {
              inFlight = null;
            }
          })();
        }
        return await inFlight;
      },
    };
  }

  private async downloadFile(
    entry: NativeTaskEntry,
    file: PlannedFile,
    speed: SpeedTracker,
    signal?: AbortSignal,
  ): Promise<void> {
    await mkdir(dirname(file.destPath), { recursive: true });

    const transport = this.getTransport();
    const dlInfo = await fetchQuarkFileDownload(transport, file.fid);
    if (dlInfo.sizeBytes !== null && dlInfo.sizeBytes >= 0) {
      file.sizeBytes = dlInfo.sizeBytes;
      if (entry.files.length === 1) {
        entry.sizeBytes = dlInfo.sizeBytes;
      }
    }

    const refresher = this.createUrlRefresher(file.fid, dlInfo.downloadUrl);

    if (file.sizeBytes === 0) {
      const handle = await open(file.partialPath, "w");
      await handle.close();
      await rename(file.partialPath, file.destPath);
      return;
    }

    const canMultipart = this.concurrency > 1 &&
      file.sizeBytes >= this.minMultipartBytes &&
      (file.singleDownloaded ?? 0) === 0;

    if (canMultipart) {
      const fellBack = await this.downloadMultipart(
        entry,
        file,
        refresher,
        speed,
        signal,
      );
      if (!fellBack) return;
      // Server ignored Range (returned 200); discard sparse partial and restart cleanly.
      await rm(file.partialPath, { force: true }).catch(() => {});
      delete file.chunks;
      file.singleDownloaded = 0;
      recomputeTransferredBytes(entry);
    }

    await this.downloadSingleStream(entry, file, refresher, speed, signal);
  }

  /**
   * Download `file` using bounded parallel HTTP Range workers writing to
   * disjoint offsets via positional `pwrite`. Returns `true` if the server
   * ignored Range (`200`) and the caller should fall back to single-stream.
   */
  private async downloadMultipart(
    entry: NativeTaskEntry,
    file: PlannedFile,
    refresher: UrlRefresher,
    speed: SpeedTracker,
    signal?: AbortSignal,
  ): Promise<boolean> {
    let partialExists = false;
    try {
      await stat(file.partialPath);
      partialExists = true;
    } catch {
      partialExists = false;
    }

    if (
      !partialExists ||
      !file.chunks ||
      !chunksCoverFile(file.chunks, file.sizeBytes)
    ) {
      file.chunks = planChunks(
        file.sizeBytes,
        this.chunkSizeBytes,
        this.concurrency,
      );
      recomputeTransferredBytes(entry);
      await this.flushPersist();
    }

    const chunks = file.chunks;
    const handle = await open(file.partialPath, partialExists ? "r+" : "w+");
    const localAbort = new AbortController();
    const { signal: workerSignal, cleanup } = combineSignals(
      signal,
      localAbort.signal,
    );

    let fallbackToSingleStream = false;
    let firstError: unknown = null;
    let nextChunkIndex = 0;

    const worker = async (): Promise<void> => {
      while (!workerSignal.aborted) {
        let idx = -1;
        while (nextChunkIndex < chunks.length) {
          const candidate = nextChunkIndex++;
          const chunk = chunks[candidate]!;
          const chunkLen = chunk.end - chunk.start + 1;
          if (chunk.downloaded < chunkLen) {
            idx = candidate;
            break;
          }
        }
        if (idx === -1) return;

        const chunk = chunks[idx]!;
        const fallback = await this.downloadChunk(
          entry,
          file,
          chunk,
          handle,
          refresher,
          speed,
          workerSignal,
        );
        if (fallback) {
          fallbackToSingleStream = true;
          localAbort.abort();
          return;
        }
      }
    };

    try {
      const workerCount = Math.min(this.concurrency, chunks.length);
      const results = await Promise.allSettled(
        Array.from({ length: workerCount }, () => worker()),
      );
      for (const result of results) {
        if (result.status === "rejected" && firstError === null) {
          if (!fallbackToSingleStream && !isAbortError(result.reason, workerSignal)) {
            firstError = result.reason;
          }
        }
      }
    } finally {
      cleanup();
      await handle.close().catch(() => {});
    }

    if (fallbackToSingleStream) return true;
    if (firstError !== null) throw firstError;
    if (signal?.aborted) return false;

    for (const chunk of chunks) {
      const expected = chunk.end - chunk.start + 1;
      if (chunk.downloaded !== expected) {
        throw new Error(
          `Incomplete chunk [${chunk.start}-${chunk.end}]: got ${chunk.downloaded}/${expected} bytes`,
        );
      }
    }

    await rename(file.partialPath, file.destPath);
    return false;
  }

  private async downloadChunk(
    entry: NativeTaskEntry,
    file: PlannedFile,
    chunk: ChunkState,
    handle: FileHandle,
    refresher: UrlRefresher,
    speed: SpeedTracker,
    signal: AbortSignal,
  ): Promise<boolean> {
    const chunkLen = chunk.end - chunk.start + 1;
    let attempts = 0;
    let refreshedAuth = false;

    while (chunk.downloaded < chunkLen) {
      if (signal.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }

      const start = chunk.start + chunk.downloaded;
      const seenGeneration = refresher.getGeneration();
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

      try {
        const { response } = await this.requestRange(
          refresher.getUrl(),
          `bytes=${start}-${chunk.end}`,
          signal,
        );

        if (response.status === 412 || response.status === 403) {
          await response.body?.cancel();
          if (refreshedAuth && attempts >= this.maxRetries) {
            throw new Error(`CDN returned HTTP ${response.status}`);
          }
          refreshedAuth = true;
          attempts += 1;
          await refresher.refresh(seenGeneration);
          continue;
        }

        if (response.status === 200) {
          // Server ignored Range header; caller falls back to single-stream.
          await response.body?.cancel();
          return true;
        }

        if (response.status === 416) {
          await response.body?.cancel();
          if (chunk.downloaded >= chunkLen) return false;
          if (attempts >= this.maxRetries) {
            throw new Error("CDN returned HTTP 416 for incomplete chunk");
          }
          attempts += 1;
          entry.transferredBytes = Math.max(0, entry.transferredBytes - chunk.downloaded);
          chunk.downloaded = 0;
          continue;
        }

        if (response.status !== 206) {
          await response.body?.cancel();
          throw new Error(`CDN returned HTTP ${response.status}`);
        }

        reader = response.body?.getReader() ?? null;
        if (!reader) throw new Error("CDN response body was empty");

        const bytesBeforeAttempt = chunk.downloaded;
        while (chunk.downloaded < chunkLen) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const remaining = chunkLen - chunk.downloaded;
          const slice = value.byteLength > remaining
            ? value.subarray(0, remaining)
            : value;
          const writePos = chunk.start + chunk.downloaded;
          await writeAll(handle, slice, writePos);
          chunk.downloaded += slice.byteLength;
          this.recordBytes(entry, speed, slice.byteLength);
        }

        if (chunk.downloaded > bytesBeforeAttempt) {
          // Forward progress resets transient retry budget and auth flag.
          attempts = 0;
          refreshedAuth = false;
        }
        if (chunk.downloaded < chunkLen) {
          throw new Error(
            `Chunk [${chunk.start}-${chunk.end}] ended early at ${chunk.downloaded}/${chunkLen}`,
          );
        }
      } catch (error) {
        if (reader) {
          await reader.cancel().catch(() => {});
        }
        if (isAbortError(error, signal)) throw error;
        if (attempts >= this.maxRetries) {
          throw error;
        }
        const delayMs = this.retryBaseDelayMs * 3 ** attempts;
        attempts += 1;
        if (delayMs > 0) {
          await sleepWithSignal(delayMs, signal);
        }
      }
    }
    return false;
  }

  private async downloadSingleStream(
    entry: NativeTaskEntry,
    file: PlannedFile,
    refresher: UrlRefresher,
    speed: SpeedTracker,
    signal?: AbortSignal,
  ): Promise<void> {
    let offset = 0;
    try {
      const st = await stat(file.partialPath);
      offset = st.size;
    } catch {
      offset = 0;
    }
    file.singleDownloaded = offset;
    recomputeTransferredBytes(entry);

    const seenGeneration = refresher.getGeneration();
    let { response } = await this.requestRange(
      refresher.getUrl(),
      offset > 0 ? `bytes=${offset}-` : null,
      signal,
    );
    if (response.status === 412 || response.status === 403) {
      await response.body?.cancel();
      const freshUrl = await refresher.refresh(seenGeneration);
      ({ response } = await this.requestRange(
        freshUrl,
        offset > 0 ? `bytes=${offset}-` : null,
        signal,
      ));
    }

    if (response.status !== 200 && response.status !== 206) {
      await response.body?.cancel();
      throw new Error(`CDN returned HTTP ${response.status}`);
    }

    // If server ignored Range and returned full 200, restart from byte 0.
    const append = response.status === 206 && offset > 0;
    if (!append) {
      offset = 0;
      file.singleDownloaded = 0;
      recomputeTransferredBytes(entry);
    }

    const reader = response.body?.getReader();
    if (!reader) throw new Error("CDN response body was empty");

    const ws = createWriteStream(file.partialPath, {
      flags: append ? "a" : "w",
    });

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (!ws.write(value)) {
          await new Promise<void>((resolve, reject) => {
            ws.once("drain", resolve);
            ws.once("error", reject);
          });
        }
        file.singleDownloaded = (file.singleDownloaded ?? 0) + value.byteLength;
        this.recordBytes(entry, speed, value.byteLength);
      }
      await new Promise<void>((resolve, reject) => {
        ws.end(() => resolve());
        ws.once("error", reject);
      });
    } catch (error) {
      ws.destroy();
      await reader.cancel().catch(() => {});
      throw error;
    }

    await rename(file.partialPath, file.destPath);
  }
}

export const nativeDownloader = new NativeHeadlessDownloader();
