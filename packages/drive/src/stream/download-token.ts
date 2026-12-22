import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { QUARK_LINK_SECRET } from "@quark/config";
import { kvStore } from "../store/kv.ts";

export type DownloadLinkDisposition = "attachment" | "inline";

export interface DownloadTokenClaims {
  readonly v: 1;
  readonly fid: string;
  readonly exp: number;
  readonly disp: DownloadLinkDisposition;
}

const SECRET_SETTING_KEY = "download_link_secret";
let cachedSecret: string | null = null;

/**
 * Resolve the HMAC-SHA256 signing secret for `/dl/:token/:filename` capability
 * URLs. An explicit `QUARK_LINK_SECRET` env var wins; otherwise a 32-byte hex
 * secret is generated once and persisted in `kvStore` (`settings`).
 */
export async function getDownloadLinkSecret(): Promise<string> {
  if (QUARK_LINK_SECRET !== "") return QUARK_LINK_SECRET;
  if (cachedSecret) return cachedSecret;

  try {
    const existing = await kvStore.getSetting<string>(SECRET_SETTING_KEY);
    if (typeof existing === "string" && existing.length >= 32) {
      cachedSecret = existing;
      return existing;
    }
    const generated = randomBytes(32).toString("hex");
    await kvStore.setSetting(SECRET_SETTING_KEY, generated);
    cachedSecret = generated;
    return generated;
  } catch {
    // Fallback when kvStore has not been opened in isolated unit tests.
    cachedSecret = randomBytes(32).toString("hex");
    return cachedSecret;
  }
}

function computeSignature(payloadB64: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(payloadB64).digest();
}

export function signDownloadToken(
  input: { fid: string; exp: number; disp?: DownloadLinkDisposition },
  secret: string,
): string {
  const payload: DownloadTokenClaims = {
    v: 1,
    fid: input.fid,
    exp: Math.trunc(input.exp),
    disp: input.disp ?? "attachment",
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const sigB64 = computeSignature(payloadB64, secret).toString("base64url");
  return `${payloadB64}.${sigB64}`;
}

export function verifyDownloadToken(
  token: string,
  secret: string,
  nowMs = Date.now(),
): DownloadTokenClaims | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts as [string, string];
  if (!payloadB64 || !sigB64) return null;

  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(sigB64, "base64url");
  } catch {
    return null;
  }
  const expectedSig = computeSignature(payloadB64, secret);
  if (
    actualSig.byteLength !== expectedSig.byteLength ||
    !timingSafeEqual(actualSig, expectedSig)
  ) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    );
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1) return null;
  if (typeof record.fid !== "string" || record.fid.trim() === "") return null;
  if (
    typeof record.exp !== "number" ||
    !Number.isFinite(record.exp) ||
    record.exp * 1000 <= nowMs
  ) {
    return null;
  }
  const disp = record.disp === "inline" ? "inline" : record.disp === "attachment"
    ? "attachment"
    : null;
  if (!disp) return null;

  return {
    v: 1,
    fid: record.fid,
    exp: Math.trunc(record.exp),
    disp,
  };
}

export function sanitizeDownloadPathName(fileName: string): string {
  const cleaned = fileName
    .replace(/[\x00-\x1f\x7f/\\]+/g, "_")
    .trim();
  return cleaned === "" || cleaned === "." || cleaned === ".."
    ? "download"
    : cleaned;
}

export function buildDownloadCapabilityPath(
  token: string,
  fileName: string,
): string {
  const safeName = sanitizeDownloadPathName(fileName);
  return `/dl/${encodeURIComponent(token)}/${encodeURIComponent(safeName)}`;
}

function encodeRfc5987ValueChars(input: string): string {
  return encodeURIComponent(input).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Format an RFC 6266 Content-Disposition header carrying both an ASCII-safe
 * quoted `filename="..."` fallback and a full UTF-8 `filename*=UTF-8''...`
 * parameter so CJK filenames survive every browser and CLI downloader.
 */
export function buildRfc6266ContentDisposition(
  disposition: DownloadLinkDisposition,
  fileName: string,
): string {
  const safeName = sanitizeDownloadPathName(fileName);
  const asciiFallback = safeName
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\]/g, "_");
  const fallback = asciiFallback.trim() || "download";
  const utf8Encoded = encodeRfc5987ValueChars(safeName);
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${utf8Encoded}`;
}
