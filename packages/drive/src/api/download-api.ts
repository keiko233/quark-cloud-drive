import type { QuarkTransport } from "./http.ts";
import {
  asObjectOrNull,
  buildQuarkApiUrl,
  QuarkApiError,
  readFiniteNumber,
  readString,
  requestQuarkApi,
} from "./http.ts";

const DOWNLOAD_API_TIMEOUT_MS = 10_000;

type JsonObject = Record<string, unknown>;

export interface QuarkFileDownloadEntry {
  fid: string;
  name: string;
  dir: boolean;
  sizeBytes: number | null;
  md5: string | null;
  formatType: string | null;
  downloadUrl: string;
  raw: JsonObject;
}

export function buildQuarkFileDownloadUrl(): string {
  return buildQuarkApiUrl("/1/clouddrive/file/download");
}

/**
 * Endpoint used by the Quark desktop client to rotate/flush the short-lived
 * `__puus` download session cookie (~3h TTL).
 */
export function buildQuarkAuthFlushUrl(): string {
  return buildQuarkApiUrl("/1/clouddrive/auth/pc/flush");
}

export function parseQuarkFileDownloadEntry(
  value: unknown,
): QuarkFileDownloadEntry {
  const entry = asObjectOrNull(value);
  const fid = readString(entry?.fid);
  const downloadUrl = readString(entry?.download_url);
  if (!entry || fid === undefined || downloadUrl === undefined) {
    throw new QuarkApiError("file/download returned an invalid entry");
  }

  const size = readFiniteNumber(entry.size);
  return {
    fid,
    name: readString(entry.file_name) ?? fid,
    dir: entry.dir === true,
    sizeBytes: size !== undefined && size >= 0 ? Math.trunc(size) : null,
    md5: readString(entry.md5) ?? null,
    formatType: readString(entry.format_type) ?? null,
    downloadUrl,
    raw: entry,
  };
}

/**
 * Resolve signed CDN `download_url` metadata for a batch of file `fids`.
 * Executed through the Quark desktop renderer transport so the request carries
 * the authentic Electron User-Agent (bypassing `code=23018` size gates).
 */
export async function fetchQuarkFileDownloads(
  transport: QuarkTransport,
  fids: readonly string[],
): Promise<QuarkFileDownloadEntry[]> {
  if (fids.length === 0) return [];
  const envelope = await requestQuarkApi(transport, {
    method: "POST",
    url: buildQuarkFileDownloadUrl(),
    body: { fids: [...fids], support_error_code: ["41060"] },
    timeoutMs: DOWNLOAD_API_TIMEOUT_MS,
  });

  if (!Array.isArray(envelope.data)) {
    throw new QuarkApiError("file/download returned invalid data");
  }
  return envelope.data.map(parseQuarkFileDownloadEntry);
}

export async function fetchQuarkFileDownload(
  transport: QuarkTransport,
  fid: string,
): Promise<QuarkFileDownloadEntry> {
  const entries = await fetchQuarkFileDownloads(transport, [fid]);
  const entry = entries.find((candidate) => candidate.fid === fid) ??
    entries[0];
  if (!entry) {
    throw new QuarkApiError("file/download returned no entry for the fid");
  }
  return entry;
}
