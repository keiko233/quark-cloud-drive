import type {
  QuarkCreateFolderResult,
  QuarkDeleteFilesResult,
  QuarkMoveFilesResult,
  QuarkRenameFileResult,
} from "@quark/contract/schemas";
import { log } from "@quark/config";
import {
  createQuarkFolder,
  deleteQuarkFiles,
  moveQuarkFiles,
  renameQuarkFile,
} from "../api/file-ops-api.ts";
import { userInfoCache } from "../cache/caches.ts";
import { deleteCachedDownloadTarget } from "./download-links.ts";
import { getQuarkTransport } from "./quark-session.ts";

export interface RenameFileInput {
  fid: string;
  name: string;
  raw?: boolean;
}

export interface MoveFilesInput {
  fids: string[];
  toFid: string;
  raw?: boolean;
}

export interface CreateFolderInput {
  parentFid?: string;
  name: string;
  raw?: boolean;
}

export interface DeleteFilesInput {
  fids: string[];
  raw?: boolean;
}

/** Rename a file or folder through `POST /1/clouddrive/file/rename`. */
export async function renameFile(
  input: RenameFileInput,
): Promise<QuarkRenameFileResult> {
  const transport = getQuarkTransport();
  const result = await renameQuarkFile(transport, {
    fid: input.fid,
    name: input.name,
  });
  deleteCachedDownloadTarget(result.fid);
  log.debug(`renameFile: fid=${result.fid} -> ${result.name}`);
  return {
    fid: result.fid,
    name: result.name,
    ...(input.raw === true ? { raw: result.raw } : {}),
  };
}

/** Move one or more files/folders through `POST /1/clouddrive/file/move`. */
export async function moveFiles(
  input: MoveFilesInput,
): Promise<QuarkMoveFilesResult> {
  const transport = getQuarkTransport();
  const result = await moveQuarkFiles(transport, {
    fids: input.fids,
    toFid: input.toFid,
  });
  log.debug(
    `moveFiles: ${result.fids.length} item(s) -> toFid=${result.toFid} taskId=${result.taskId ?? "sync"}`,
  );
  return {
    taskId: result.taskId,
    fids: result.fids,
    toFid: result.toFid,
    finished: result.finished,
    ...(input.raw === true ? { raw: result.raw } : {}),
  };
}

/** Create a folder through `POST /1/clouddrive/file`. */
export async function createFolder(
  input: CreateFolderInput,
): Promise<QuarkCreateFolderResult> {
  const transport = getQuarkTransport();
  const result = await createQuarkFolder(transport, {
    parentFid: input.parentFid,
    name: input.name,
  });
  log.debug(
    `createFolder: fid=${result.fid} name=${result.name} parentFid=${result.parentFid}`,
  );
  return {
    fid: result.fid,
    name: result.name,
    parentFid: result.parentFid,
    ...(input.raw === true ? { raw: result.raw } : {}),
  };
}

/** Delete one or more files/folders through `POST /1/clouddrive/file/delete`. */
export async function deleteFiles(
  input: DeleteFilesInput,
): Promise<QuarkDeleteFilesResult> {
  const transport = getQuarkTransport();
  const result = await deleteQuarkFiles(transport, {
    fids: input.fids,
  });
  for (const fid of result.fids) deleteCachedDownloadTarget(fid);
  userInfoCache.delete("s");
  log.debug(
    `deleteFiles: ${result.fids.length} item(s) taskId=${result.taskId ?? "sync"}`,
  );
  return {
    taskId: result.taskId,
    fids: result.fids,
    finished: result.finished,
    ...(input.raw === true ? { raw: result.raw } : {}),
  };
}
