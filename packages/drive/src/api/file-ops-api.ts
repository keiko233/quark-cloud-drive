import type { QuarkTransport } from "./http.ts";
import { ROOT_FID } from "./file-info-api.ts";
import {
  asObjectOrNull,
  buildQuarkApiUrl,
  QuarkApiError,
  readString,
  requestQuarkApi,
} from "./http.ts";
import { QuarkInputError } from "../download-targets.ts";

const FILE_OPS_TIMEOUT_MS = 8_000;

type JsonObject = Record<string, unknown>;

export interface QuarkRenameResult {
  fid: string;
  name: string;
  raw: JsonObject;
}

export interface QuarkMoveResult {
  taskId: string | null;
  fids: string[];
  toFid: string;
  finished: boolean;
  raw: JsonObject;
}

export interface QuarkCreateFolderResult {
  fid: string;
  name: string;
  parentFid: string;
  raw: JsonObject;
}

export interface QuarkDeleteResult {
  taskId: string | null;
  fids: string[];
  finished: boolean;
  raw: JsonObject;
}

function validateFid(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new QuarkInputError(`${label} is required`);
  }
  return trimmed;
}

function validateFids(values: readonly string[], action: string): string[] {
  if (!Array.isArray(values) || values.length === 0) {
    throw new QuarkInputError(`${action}: fids must contain at least one id`);
  }
  const seen = new Set<string>();
  const fids: string[] = [];
  for (const raw of values) {
    const fid = raw.trim();
    if (fid === "") {
      throw new QuarkInputError(`${action}: fids cannot contain empty ids`);
    }
    if (seen.has(fid)) continue;
    seen.add(fid);
    fids.push(fid);
  }
  return fids;
}

function validateEntryName(value: string, action: string): string {
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new QuarkInputError(`${action}: name is required`);
  }
  if (trimmed === "." || trimmed === "..") {
    throw new QuarkInputError(`${action}: name cannot be "." or ".."`);
  }
  if (/[\\/\0]/.test(trimmed)) {
    throw new QuarkInputError(
      `${action}: name cannot contain path separators ("/" or "\\")`,
    );
  }
  return trimmed;
}

function parseTaskOutcome(data: JsonObject): {
  taskId: string | null;
  finished: boolean;
} {
  const taskId = readString(data.task_id)?.trim() || null;
  const finished = typeof data.finish === "boolean"
    ? data.finish
    : taskId === null;
  return { taskId, finished };
}

export function buildQuarkFileRenameUrl(): string {
  return buildQuarkApiUrl("/1/clouddrive/file/rename");
}

export function buildQuarkFileMoveUrl(): string {
  return buildQuarkApiUrl("/1/clouddrive/file/move");
}

export function buildQuarkFileCreateUrl(): string {
  return buildQuarkApiUrl("/1/clouddrive/file");
}

export function buildQuarkFileDeleteUrl(): string {
  return buildQuarkApiUrl("/1/clouddrive/file/delete");
}

/** Rename a single file or folder via `POST /1/clouddrive/file/rename`. */
export async function renameQuarkFile(
  transport: QuarkTransport,
  input: { fid: string; name: string },
): Promise<QuarkRenameResult> {
  const fid = validateFid(input.fid, "renameFile: fid");
  const name = validateEntryName(input.name, "renameFile");

  const envelope = await requestQuarkApi(transport, {
    method: "POST",
    url: buildQuarkFileRenameUrl(),
    body: {
      fid,
      file_name: name,
    },
    timeoutMs: FILE_OPS_TIMEOUT_MS,
  });

  const data = asObjectOrNull(envelope.data) ?? {};
  return {
    fid: readString(data.fid) ?? fid,
    name: readString(data.file_name) ?? name,
    raw: data,
  };
}

/** Move one or more files/folders via `POST /1/clouddrive/file/move`. */
export async function moveQuarkFiles(
  transport: QuarkTransport,
  input: { fids: readonly string[]; toFid: string },
): Promise<QuarkMoveResult> {
  const fids = validateFids(input.fids, "moveFiles");
  const toFid = validateFid(input.toFid, "moveFiles: toFid");

  const envelope = await requestQuarkApi(transport, {
    method: "POST",
    url: buildQuarkFileMoveUrl(),
    body: {
      action_type: 1,
      to_pdir_fid: toFid,
      filelist: fids,
      exclude_fids: [],
    },
    timeoutMs: FILE_OPS_TIMEOUT_MS,
  });

  const data = asObjectOrNull(envelope.data) ?? {};
  const { taskId, finished } = parseTaskOutcome(data);
  return {
    taskId,
    fids,
    toFid,
    finished,
    raw: data,
  };
}

/** Create a folder via `POST /1/clouddrive/file`. */
export async function createQuarkFolder(
  transport: QuarkTransport,
  input: { parentFid?: string; name: string },
): Promise<QuarkCreateFolderResult> {
  const parentFid = input.parentFid === undefined
    ? ROOT_FID
    : validateFid(input.parentFid, "createFolder: parentFid");
  const name = validateEntryName(input.name, "createFolder");

  const envelope = await requestQuarkApi(transport, {
    method: "POST",
    url: buildQuarkFileCreateUrl(),
    body: {
      pdir_fid: parentFid,
      file_name: name,
      dir_path: "",
      dir_init_lock: false,
    },
    timeoutMs: FILE_OPS_TIMEOUT_MS,
  });

  const data = asObjectOrNull(envelope.data) ?? {};
  const fid = readString(data.fid);
  if (fid === undefined) {
    throw new QuarkApiError("Quark did not return a folder fid");
  }

  return {
    fid,
    name: readString(data.file_name) ?? name,
    parentFid: readString(data.pdir_fid) ?? parentFid,
    raw: data,
  };
}

/** Delete one or more files/folders via `POST /1/clouddrive/file/delete`. */
export async function deleteQuarkFiles(
  transport: QuarkTransport,
  input: { fids: readonly string[] },
): Promise<QuarkDeleteResult> {
  const fids = validateFids(input.fids, "deleteFiles");

  const envelope = await requestQuarkApi(transport, {
    method: "POST",
    url: buildQuarkFileDeleteUrl(),
    body: {
      action_type: 2,
      filelist: fids,
      exclude_fids: [],
    },
    timeoutMs: FILE_OPS_TIMEOUT_MS,
  });

  const data = asObjectOrNull(envelope.data) ?? {};
  const { taskId, finished } = parseTaskOutcome(data);
  return {
    taskId,
    fids,
    finished,
    raw: data,
  };
}
