// Pure-Bun local download engine for `QUARK_MODE=headless`.
//
// Downloads single files or recursive folders directly to the configured Unix
// destination via Quark's CDN using authenticated PC headers, cross-domain 302
// redirect auth preservation, transparent 412/__puus recovery, `.qkdownloading`
// partial files with Range resume, and pause/resume/cancel task control.

import { mkdir, rename, rm, stat } from "node:fs/promises";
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
import { log } from "@quark/config";
import { QUARK_PARTIAL_DOWNLOAD_SUFFIX } from "../browser/download-engine.ts";
import { fetchQuarkFileDownload } from "../api/download-api.ts";
import { listQuarkFolder } from "../api/file-list-api.ts";
import type { QuarkTransport } from "../api/http.ts";
import { createDirectQuarkTransport, flushDirectPuus } from "../api/direct-transport.ts";
import { cookieStore } from "../store/cookie-store.ts";

const MAX_REDIRECT_HOPS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

interface PlannedFile {
  fid: string;
  destPath: string;
  partialPath: string;
  sizeBytes: number;
  done: boolean;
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

function sanitizeSegment(name: string): string {
  return name.replace(/[\\/\0]/g, "_").trim() || "download";
}

export class NativeHeadlessDownloader {
  private readonly tasks = new Map<string, NativeTaskEntry>();
  private readonly transportOverride?: QuarkTransport;
  private readonly fetchImpl: typeof fetch;

  constructor(options: NativeDownloaderOptions = {}) {
    this.transportOverride = options.transport;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private getTransport(): QuarkTransport {
    return this.transportOverride ??
      createDirectQuarkTransport({ fetchImpl: this.fetchImpl });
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
    void this.runTask(entry);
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
      if (
        entry.status === "running" ||
        entry.status === "init" ||
        entry.status === "ready" ||
        entry.status === "new"
      ) {
        return true;
      }
    }
    return false;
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
        if (entry.status === "running" || entry.status === "init") {
          entry.status = "pause";
          entry.statusCode = statusCodeFor("pause");
          entry.speedBytesPerSec = 0;
          entry.updatedAt = Date.now();
          entry.controller?.abort();
          entry.controller = null;
          applied.push(id);
        }
      } else if (operation === "resume") {
        if (entry.status === "pause" || entry.status === "error") {
          entry.status = "running";
          entry.statusCode = statusCodeFor("running");
          entry.error = null;
          entry.updatedAt = Date.now();
          entry.controller = new AbortController();
          void this.runTask(entry);
          applied.push(id);
        }
      } else if (operation === "cancel") {
        entry.status = "cancel";
        entry.statusCode = statusCodeFor("cancel");
        entry.speedBytesPerSec = 0;
        entry.updatedAt = Date.now();
        entry.controller?.abort();
        entry.controller = null;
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
    try {
      await this.planFiles(entry);
      for (const file of entry.files) {
        if (file.done) continue;
        if (signal?.aborted) return;
        await this.downloadSingleFile(entry, file, signal);
        file.done = true;
      }
      if (signal?.aborted) return;
      entry.status = "finish";
      entry.statusCode = statusCodeFor("finish");
      entry.speedBytesPerSec = 0;
      entry.finishedAt = Date.now();
      entry.updatedAt = entry.finishedAt;
      entry.controller = null;
    } catch (error) {
      if (signal?.aborted || entry.status === "pause" || entry.status === "cancel") {
        return;
      }
      entry.status = "error";
      entry.statusCode = statusCodeFor("error");
      entry.speedBytesPerSec = 0;
      entry.error = error instanceof Error ? error.message : String(error);
      entry.updatedAt = Date.now();
      entry.controller = null;
      log.warn(`headless download ${entry.taskId} failed: ${entry.error}`);
    }
  }

  private async fetchWithRedirects(
    url: string,
    offset: number,
    signal?: AbortSignal,
  ): Promise<Response> {
    let currentUrl = url;
    const cookie = cookieStore.getHeader();
    const userAgent = cookieStore.getUserAgent();

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const headers: Record<string, string> = {
        "user-agent": userAgent,
        referer: "https://pan.quark.cn/",
      };
      if (cookie) headers["cookie"] = cookie;
      if (offset > 0) headers["range"] = `bytes=${offset}-`;

      const resp = await this.fetchImpl(currentUrl, {
        method: "GET",
        headers,
        redirect: "manual",
        signal,
      });

      if (REDIRECT_STATUSES.has(resp.status)) {
        const location = resp.headers.get("location");
        await resp.body?.cancel();
        if (!location) throw new Error(`Redirect ${resp.status} without Location`);
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      return resp;
    }
    throw new Error("Too many CDN redirects");
  }

  private async downloadSingleFile(
    entry: NativeTaskEntry,
    file: PlannedFile,
    signal?: AbortSignal,
  ): Promise<void> {
    await mkdir(dirname(file.destPath), { recursive: true });
    let offset = 0;
    try {
      const st = await stat(file.partialPath);
      offset = st.size;
    } catch {
      offset = 0;
    }

    const transport = this.getTransport();
    let dlInfo = await fetchQuarkFileDownload(transport, file.fid);
    if (dlInfo.sizeBytes !== null && entry.files.length === 1) {
      entry.sizeBytes = dlInfo.sizeBytes;
      file.sizeBytes = dlInfo.sizeBytes;
    }

    let resp = await this.fetchWithRedirects(dlInfo.downloadUrl, offset, signal);
    if (resp.status === 412 || resp.status === 403) {
      await resp.body?.cancel();
      await flushDirectPuus({ fetchImpl: this.fetchImpl });
      dlInfo = await fetchQuarkFileDownload(transport, file.fid);
      resp = await this.fetchWithRedirects(dlInfo.downloadUrl, offset, signal);
    }

    if (resp.status !== 200 && resp.status !== 206) {
      await resp.body?.cancel();
      throw new Error(`CDN returned HTTP ${resp.status}`);
    }

    // If server ignored Range and returned full 200, restart from byte 0.
    const append = resp.status === 206 && offset > 0;
    if (!append) offset = 0;

    const reader = resp.body?.getReader();
    if (!reader) throw new Error("CDN response body was empty");

    const ws = createWriteStream(file.partialPath, {
      flags: append ? "a" : "w",
    });
    let lastSampleAt = Date.now();
    let sampleBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!ws.write(value)) {
          await new Promise<void>((resolve, reject) => {
            ws.once("drain", resolve);
            ws.once("error", reject);
          });
        }
        entry.transferredBytes += value.byteLength;
        sampleBytes += value.byteLength;
        const now = Date.now();
        const elapsed = now - lastSampleAt;
        if (elapsed >= 500) {
          entry.speedBytesPerSec = Math.round((sampleBytes * 1000) / elapsed);
          entry.updatedAt = now;
          lastSampleAt = now;
          sampleBytes = 0;
        }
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
