import type { QuarkDownloadStartResult } from "@quark/contract/schemas";
import { QuarkApiError } from "../api/http.ts";
import { IS_HEADLESS_MODE, log, QUARK_DOWNLOADS_DIR } from "@quark/config";
import { nativeDownloader } from "../stream/native-downloader.ts";
import { getQuarkPage, getQuarkTransport } from "./quark-session.ts";
import {
  resolveDownloadDirInBrowser,
  startQuarkDownloadInBrowser,
} from "../browser/download-engine.ts";
import { fetchQuarkFileInfo } from "../api/file-info-api.ts";
import { resolveDownloadTargetDir } from "../download-targets.ts";

export interface StartDownloadInput {
  fid: string;
  targetDir?: string;
  raw?: boolean;
}

/** Resolve file metadata then enqueue it in the app's native downloader. */
export async function startDownload(
  input: StartDownloadInput,
): Promise<QuarkDownloadStartResult> {
  const fid = input.fid.trim();
  if (fid === "") throw new Error("startDownload: fid is required");

  if (IS_HEADLESS_MODE) {
    const defaultUnixDir = QUARK_DOWNLOADS_DIR || "/tmp/quark-downloads";
    const target = resolveDownloadTargetDir({
      targetDir: input.targetDir,
      defaultWineDir: "C:\\users\\wineuser\\Downloads",
      defaultUnixDir,
    });
    const info = await fetchQuarkFileInfo(getQuarkTransport(), fid);
    const task = nativeDownloader.start({
      fid: info.fid,
      name: info.name,
      dir: info.dir,
      sizeBytes: info.size ?? null,
      unixDir: target.unixPath ?? defaultUnixDir,
    });
    log.debug(
      `startDownload (headless): queued fid=${info.fid} dir=${info.dir} to ${target.unixPath ?? defaultUnixDir}`,
    );
    return {
      fid: info.fid,
      name: info.name,
      dir: info.dir,
      sizeBytes: info.size ?? null,
      directory: target.unixPath ?? defaultUnixDir,
      taskId: task.taskId,
      ...(input.raw === true ? { raw: { getFile: info.raw, task } } : {}),
    };
  }

  const page = await getQuarkPage();
  const defaultWineDir = await resolveDownloadDirInBrowser(page);
  // Validate `targetDir` before making upstream file/info calls when possible,
  // while keeping the renderer's resolved default Downloads path authoritative.
  const target = resolveDownloadTargetDir({
    targetDir: input.targetDir,
    defaultWineDir,
  });
  const info = await fetchQuarkFileInfo(getQuarkTransport(page), fid);

  const started = await startQuarkDownloadInBrowser(page, {
    fid: info.fid,
    name: info.name,
    dirFid: info.parentFid,
    sizeBytes: info.size ?? null,
    dir: info.dir,
    savePath: target.winePath,
  });
  if (started.taskId === null) {
    throw new QuarkApiError(
      "Quark did not return a local download task ID; check list_downloads before retrying",
    );
  }

  log.debug(
    `startDownload: queued fid=${info.fid} dir=${info.dir} to ${target.winePath} (mount=${target.mountAlias})`,
  );

  return {
    fid: info.fid,
    name: info.name,
    dir: info.dir,
    sizeBytes: info.size ?? null,
    directory: target.winePath,
    taskId: started.taskId,
    ...(input.raw === true
      ? { raw: { getFile: info.raw, task: started.raw } }
      : {}),
  };
}
