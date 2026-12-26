import { IS_HEADLESS_MODE, log, QUARK_LINK_TTL_SECONDS } from "@quark/config";
import { createDirectQuarkTransport, flushDirectPuus } from "../api/direct-transport.ts";
import { cookieStore } from "../store/cookie-store.ts";
import type { CdpCookie, CdpPage } from "../browser/cdp-client.ts";
import {
  buildQuarkAuthFlushUrl,
  fetchQuarkFileDownload,
} from "../api/download-api.ts";
import { fetchQuarkFileInfo } from "../api/file-info-api.ts";
import { QuarkApiError } from "../api/http.ts";
import { buildQuarkUserInfoUrl } from "../api/user-info-api.ts";
import { requestInRenderer } from "../browser/renderer-http.ts";
import { QuarkInputError } from "../download-targets.ts";
import {
  buildDownloadCapabilityPath,
  type DownloadLinkDisposition,
  getDownloadLinkSecret,
  signDownloadToken,
} from "../stream/download-token.ts";
import { getQuarkPage, getQuarkTransport } from "./quark-session.ts";

export const QUARK_COOKIE_URLS = [
  "https://pan.quark.cn/",
  "https://drive-pc.quark.cn/",
  "https://drive.quark.cn/",
  "https://dl-pc-zb.drive.quark.cn/",
  "https://dl-pc-zb.pds.quark.cn/",
] as const;

export const FALLBACK_QUARK_PC_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "quark-cloud-drive/3.2.6 Chrome/100.0.4896.160 Electron/18.3.5.12-a038f7b798 " +
  "Safari/537.36 Channel/pckk_other_ch";

/** Proactively flush `__puus` when its reported expiration is within 10 minutes. */
const PUUS_MIN_REMAINING_MS = 10 * 60_000;
/** Proactively rotate `__puus` after 2.5h (Quark CDN enforces a ~3h TTL). */
const PUUS_MAX_AGE_MS = 150 * 60_000;
/** Reuse resolved CDN `download_url` for 45 minutes (signed `auth_key` lasts ~1h). */
const DOWNLOAD_TARGET_TTL_MS = 45 * 60_000;
const MAX_CACHED_TARGETS = 512;

export interface CachedDownloadTarget {
  readonly fid: string;
  readonly name: string;
  readonly sizeBytes: number | null;
  readonly md5: string | null;
  readonly formatType: string | null;
  readonly downloadUrl: string;
  readonly cookieHeader: string;
  readonly userAgent: string;
  readonly cachedAt: number;
  readonly urlExpiresAt: number;
}

export interface CreateDownloadLinkInput {
  fid: string;
  ttlSeconds?: number;
  inline?: boolean;
  raw?: boolean;
}

export interface PreparedDownloadLink {
  fid: string;
  name: string;
  sizeBytes: number | null;
  md5: string | null;
  formatType: string | null;
  path: string;
  expiresAt: number;
  disposition: DownloadLinkDisposition;
  raw?: Record<string, unknown>;
}

// Intentionally survives `Sleeper` idle shutdowns (`setBrowser(null)`): once a
// link's CDN URL and cookies are cached here, Bun streams multi-GB transfers
// directly from Quark's CDN while Wine/Electron sleeps at ~60-80 MiB container
// RSS. Wine is woken via single-flight `withSession` only on cold cache miss or
// upstream 412/403 expiry.
const targetCache = new Map<string, CachedDownloadTarget>();
const inFlightTargetRefreshes = new Map<string, Promise<CachedDownloadTarget>>();
let lastPuusFlushAt = 0;

export function clearDownloadTargetCache(): void {
  targetCache.clear();
  inFlightTargetRefreshes.clear();
  lastPuusFlushAt = 0;
}

export function deleteCachedDownloadTarget(fid: string): void {
  targetCache.delete(fid);
}

export function getCachedDownloadTarget(
  fid: string,
  nowMs = Date.now(),
): CachedDownloadTarget | null {
  const existing = targetCache.get(fid);
  if (!existing) return null;
  if (existing.urlExpiresAt <= nowMs) {
    targetCache.delete(fid);
    return null;
  }
  return existing;
}

export function setCachedDownloadTarget(target: CachedDownloadTarget): void {
  if (targetCache.has(target.fid)) {
    targetCache.delete(target.fid);
  } else if (targetCache.size >= MAX_CACHED_TARGETS) {
    const oldestKey = targetCache.keys().next().value;
    if (oldestKey !== undefined) targetCache.delete(oldestKey);
  }
  targetCache.set(target.fid, target);
}

function mergeCookiesByName(cookies: readonly CdpCookie[]): Map<string, CdpCookie> {
  const map = new Map<string, CdpCookie>();
  for (const cookie of cookies) {
    if (!cookie.name || !cookie.value) continue;
    const prev = map.get(cookie.name);
    if (!prev) {
      map.set(cookie.name, cookie);
      continue;
    }
    // Prefer domain-wide `.quark.cn` cookies or strictly newer expirations.
    const prevWide = prev.domain.startsWith(".");
    const nextWide = cookie.domain.startsWith(".");
    if (
      (nextWide && !prevWide) ||
      (nextWide === prevWide && cookie.expires >= prev.expires)
    ) {
      map.set(cookie.name, cookie);
    }
  }
  return map;
}

function serializeCookieMap(
  cookies: ReadonlyMap<string, { value: string }>,
  omitNames?: ReadonlySet<string>,
): string {
  const parts: string[] = [];
  for (const [name, entry] of cookies.entries()) {
    if (omitNames?.has(name)) continue;
    parts.push(`${name}=${entry.value}`);
  }
  return parts.join("; ");
}

function parsePuusFromSetCookieHeaders(setCookies: readonly string[]): string | null {
  for (const header of setCookies) {
    const firstPart = header.split(";")[0]?.trim() ?? "";
    if (firstPart.startsWith("__puus=")) {
      const val = firstPart.slice("__puus=".length).trim();
      if (val !== "") return val;
    }
  }
  return null;
}

export interface CaptureAuthOptions {
  forceFlush?: boolean;
  nowMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Extract the authenticated Quark cookie jar (including `httpOnly` `__puus` /
 * `__pus`) and desktop Electron `User-Agent` via CDP, automatically flushing
 * `__puus` when missing, near expiry, or after an upstream CDN `412`/`403`.
 */
export async function captureQuarkDownloadAuth(
  page: CdpPage,
  options: CaptureAuthOptions = {},
): Promise<{ cookieHeader: string; userAgent: string }> {
  const nowMs = options.nowMs ?? Date.now();
  const fetchImpl = options.fetchImpl ?? fetch;

  let detectedUa = "";
  try {
    const evaluated = await page.evaluate(() => navigator.userAgent);
    if (typeof evaluated === "string") detectedUa = evaluated.trim();
  } catch {
    // Fall back to verified Quark PC Electron UA below.
  }
  const userAgent = detectedUa.toLowerCase().includes("quark-cloud-drive")
    ? detectedUa
    : FALLBACK_QUARK_PC_USER_AGENT;

  const readCookies = async (): Promise<Map<string, CdpCookie>> => {
    if (!page.getCookies) return new Map();
    const list = await page.getCookies(QUARK_COOKIE_URLS);
    return mergeCookiesByName(list);
  };

  let cookieMap = await readCookies();
  const initialPuus = cookieMap.get("__puus");
  const puusExpiringSoon = initialPuus !== undefined &&
    initialPuus.expires > 0 &&
    initialPuus.expires * 1000 <= nowMs + PUUS_MIN_REMAINING_MS;
  const flushStale = lastPuusFlushAt > 0 &&
    nowMs - lastPuusFlushAt >= PUUS_MAX_AGE_MS;

  const needsFlush = Boolean(options.forceFlush) ||
    !initialPuus ||
    puusExpiringSoon ||
    flushStale;

  if (needsFlush) {
    // Stage 1: Ask Quark's PC auth flush endpoint inside the Electron renderer
    // so Chromium's native cookie store absorbs `Set-Cookie: __puus=...`.
    try {
      await requestInRenderer(page, { url: buildQuarkAuthFlushUrl() });
    } catch (error) {
      log.debug(`auth/pc/flush probe finished with: ${error}`);
    }
    cookieMap = await readCookies();

    const refreshedPuus = cookieMap.get("__puus");
    const unchangedOnForce = Boolean(options.forceFlush) &&
      initialPuus !== undefined &&
      refreshedPuus?.value === initialPuus.value;

    // Stage 2 fallback: Sending an authenticated Quark API call *omitting*
    // stale `__puus` forces Quark's gateway to mint a fresh `Set-Cookie: __puus`.
    if ((!refreshedPuus || unchangedOnForce) && cookieMap.size > 0) {
      const cookieWithoutPuus = serializeCookieMap(
        cookieMap,
        new Set(["__puus"]),
      );
      if (cookieWithoutPuus !== "") {
        try {
          const resp = await fetchImpl(buildQuarkUserInfoUrl(), {
            headers: {
              Accept: "application/json, text/plain, */*",
              Cookie: cookieWithoutPuus,
              Referer: "https://pan.quark.cn/",
              "User-Agent": userAgent,
            },
          });
          const setCookies = typeof resp.headers.getSetCookie === "function"
            ? resp.headers.getSetCookie()
            : (resp.headers.get("set-cookie") ? [resp.headers.get("set-cookie")!] : []);
          await resp.body?.cancel();
          const mintedPuus = parsePuusFromSetCookieHeaders(setCookies);
          if (mintedPuus) {
            cookieMap.set("__puus", {
              name: "__puus",
              value: mintedPuus,
              domain: ".quark.cn",
              path: "/",
              expires: Math.trunc((nowMs + 3 * 3600_000) / 1000),
              httpOnly: true,
              secure: true,
            });
          }
        } catch (error) {
          log.debug(`fallback __puus Set-Cookie refresh failed: ${error}`);
        }
      }
    }
    lastPuusFlushAt = nowMs;
  }

  const cookieHeader = serializeCookieMap(cookieMap);
  if (cookieHeader === "") {
    throw new QuarkApiError(
      "Quark session cookies are unavailable; sign in and retry",
      { status: 401, code: 31001 },
    );
  }

  // Persist Wine session cookies so switching to `QUARK_MODE=headless` works seamlessly.
  void cookieStore.syncFromCdpCookies([...cookieMap.values()], userAgent);

  return { cookieHeader, userAgent };
}

async function resolveAndCacheTargetInSession(
  fid: string,
  options: {
    forceFlush?: boolean;
    nowMs?: number;
    fetchImpl?: typeof fetch;
    knownInfo?: {
      name: string;
      dir: boolean;
      size?: number;
      formatType?: string;
      raw: Record<string, unknown>;
    };
  } = {},
): Promise<{
  target: CachedDownloadTarget;
  rawFileInfo?: Record<string, unknown>;
  rawDownload: Record<string, unknown>;
}> {
  const nowMs = options.nowMs ?? Date.now();
  let transport;
  let auth: { cookieHeader: string; userAgent: string };

  if (IS_HEADLESS_MODE) {
    transport = createDirectQuarkTransport({ fetchImpl: options.fetchImpl });
    if (options.forceFlush || !cookieStore.hasPuus()) {
      await flushDirectPuus({ fetchImpl: options.fetchImpl });
    }
    const cookieHeader = cookieStore.getHeader();
    if (!cookieHeader) {
      throw new QuarkApiError(
        "Headless Quark cookies are not configured; POST /login/cookie or set QUARK_COOKIE",
        { status: 401, code: 31001 },
      );
    }
    auth = { cookieHeader, userAgent: cookieStore.getUserAgent() };
  } else {
    const page = await getQuarkPage();
    transport = getQuarkTransport(page);
    auth = await captureQuarkDownloadAuth(page, {
      forceFlush: options.forceFlush,
      nowMs,
      fetchImpl: options.fetchImpl,
    });
  }

  const info = options.knownInfo ?? await fetchQuarkFileInfo(transport, fid);
  if (info.dir) {
    throw new QuarkInputError(
      "Direct stream links currently support files only (fid is a folder); use POST /downloads for folder downloads",
    );
  }

  const downloaded = await fetchQuarkFileDownload(transport, fid);

  const target: CachedDownloadTarget = {
    fid: downloaded.fid,
    name: info.name || downloaded.name,
    sizeBytes: info.size ?? downloaded.sizeBytes,
    md5: downloaded.md5,
    formatType: info.formatType ?? downloaded.formatType,
    downloadUrl: downloaded.downloadUrl,
    cookieHeader: auth.cookieHeader,
    userAgent: auth.userAgent,
    cachedAt: nowMs,
    urlExpiresAt: nowMs + DOWNLOAD_TARGET_TTL_MS,
  };
  setCachedDownloadTarget(target);

  return {
    target,
    rawFileInfo: info.raw,
    rawDownload: downloaded.raw,
  };
}

/**
 * Mint a signed `/dl/:token/:filename` capability path and prime the in-memory
 * CDN target cache so subsequent HTTP/Range stream requests run without waking
 * Wine/Electron.
 */
export async function prepareDownloadLink(
  input: CreateDownloadLinkInput,
): Promise<PreparedDownloadLink> {
  const fid = input.fid.trim();
  if (fid === "") throw new QuarkInputError("createDownloadLink: fid is required");

  const ttlSeconds = input.ttlSeconds ?? QUARK_LINK_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 7 * 86_400) {
    throw new QuarkInputError(
      "createDownloadLink: ttlSeconds must be an integer between 60 and 604800",
    );
  }

  const nowMs = Date.now();
  const { target, rawFileInfo, rawDownload } =
    await resolveAndCacheTargetInSession(fid, { nowMs });

  const disposition: DownloadLinkDisposition = input.inline === true
    ? "inline"
    : "attachment";
  const expSeconds = Math.trunc(nowMs / 1000) + ttlSeconds;
  const secret = await getDownloadLinkSecret();
  const token = signDownloadToken(
    { fid: target.fid, exp: expSeconds, disp: disposition },
    secret,
  );
  const path = buildDownloadCapabilityPath(token, target.name);

  return {
    fid: target.fid,
    name: target.name,
    sizeBytes: target.sizeBytes,
    md5: target.md5,
    formatType: target.formatType,
    path,
    expiresAt: expSeconds * 1000,
    disposition,
    ...(input.raw === true
      ? { raw: { getFile: rawFileInfo ?? {}, download: rawDownload } }
      : {}),
  };
}

export interface ResolveStreamTargetOptions {
  forceRefresh?: boolean;
  nowMs?: number;
  fetchImpl?: typeof fetch;
  /** Session wrapper (e.g. `withDriveSession` + `OperationQueue`) invoked only on cache miss or 412/403 refresh. */
  withSession: <T>(run: () => Promise<T>) => Promise<T>;
}

/**
 * Return a ready-to-stream CDN target for `fid`. Serves directly from memory
 * while cached (keeping Wine asleep), and coalesces concurrent misses or
 * `412`/`403` refreshes per `fid` into a single session wake.
 */
export async function resolveStreamDownloadTarget(
  fid: string,
  options: ResolveStreamTargetOptions,
): Promise<CachedDownloadTarget> {
  if (!options.forceRefresh) {
    const cached = getCachedDownloadTarget(fid, options.nowMs);
    if (cached) return cached;
  }

  const existingRefresh = inFlightTargetRefreshes.get(fid);
  if (existingRefresh) return await existingRefresh;

  const refreshPromise = options
    .withSession(async () => {
      const { target } = await resolveAndCacheTargetInSession(fid, {
        forceFlush: Boolean(options.forceRefresh),
        nowMs: options.nowMs,
        fetchImpl: options.fetchImpl,
      });
      return target;
    })
    .finally(() => {
      inFlightTargetRefreshes.delete(fid);
    });

  inFlightTargetRefreshes.set(fid, refreshPromise);
  return await refreshPromise;
}
