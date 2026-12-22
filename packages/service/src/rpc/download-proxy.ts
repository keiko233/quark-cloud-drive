import { Elysia } from "elysia";
import { AppError } from "@quark/contract";
import { log } from "@quark/config";
import {
  buildRfc6266ContentDisposition,
  type CachedDownloadTarget,
  type DownloadLinkDisposition,
  getDownloadLinkSecret,
  getOperationQueue,
  isQuarkInputError,
  isQuarkLoginError,
  resolveStreamDownloadTarget,
  verifyDownloadToken,
} from "@quark/drive";
import { withDriveSession } from "../guard.ts";

const MAX_CDN_REDIRECTS = 5;
const FORWARDED_REQUEST_HEADERS = [
  "range",
  "if-range",
  "if-match",
  "if-none-match",
  "if-modified-since",
] as const;

const PASSTHROUGH_RESPONSE_HEADERS = [
  "content-type",
  "content-range",
  "accept-ranges",
  "etag",
  "last-modified",
] as const;

export interface BunTimeoutCapableServer {
  timeout?(req: Request, seconds: number): void;
}

export interface DownloadStreamHandlerOptions {
  fetchImpl?: typeof fetch;
  nowMs?: number;
  secret?: string;
  disableIdleTimeout?: (req: Request) => void;
  withSession?: <T>(run: () => Promise<T>) => Promise<T>;
}

function defaultWithSession<T>(run: () => Promise<T>): Promise<T> {
  return withDriveSession(() =>
    getOperationQueue().run("refreshStreamTarget", { coalesce: "reuse" }, run)
  );
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

/**
 * Follow up to 5 CDN redirects manually so `Cookie` (`__puus`), `User-Agent`,
 * `Referer`, and `Range` headers are preserved across cross-domain Quark CDN
 * hops instead of being stripped into a throttled fallback path.
 */
async function fetchQuarkCdnStream(
  target: CachedDownloadTarget,
  clientReq: Request,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const method = clientReq.method === "HEAD" ? "HEAD" : "GET";
  const headers = new Headers({
    Cookie: target.cookieHeader,
    "User-Agent": target.userAgent,
    Referer: "https://pan.quark.cn/",
  });
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = clientReq.headers.get(name);
    if (value) headers.set(name, value);
  }

  let currentUrl = target.downloadUrl;
  for (let hop = 0; hop <= MAX_CDN_REDIRECTS; hop++) {
    const response = await fetchImpl(currentUrl, {
      method,
      headers,
      redirect: "manual",
      signal,
    });

    if (!isRedirectStatus(response.status)) {
      return response;
    }

    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) {
      throw new Error(`Quark CDN returned HTTP ${response.status} without Location`);
    }

    const next = new URL(location, currentUrl);
    if (next.protocol !== "http:" && next.protocol !== "https:") {
      throw new Error(`Unsupported CDN redirect scheme: ${next.protocol}`);
    }
    currentUrl = next.toString();
  }

  throw new Error(`Quark CDN exceeded maximum redirect depth (${MAX_CDN_REDIRECTS})`);
}

function buildDownstreamHeaders(
  upstream: Response,
  target: CachedDownloadTarget,
  disposition: DownloadLinkDisposition,
): Headers {
  const out = new Headers();
  for (const name of PASSTHROUGH_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }

  // Mitigate `oven-sh/bun#47075`: never emit `Content-Length` alongside an
  // upstream `Transfer-Encoding` header.
  if (!upstream.headers.has("transfer-encoding")) {
    const len = upstream.headers.get("content-length");
    if (len) out.set("content-length", len);
  }

  if (upstream.status === 200 || upstream.status === 206) {
    if (!out.has("accept-ranges")) out.set("accept-ranges", "bytes");
    if (!out.has("content-type")) {
      out.set("content-type", target.formatType || "application/octet-stream");
    }
    out.set(
      "content-disposition",
      buildRfc6266ContentDisposition(disposition, target.name),
    );
  }

  out.set("cache-control", "private, no-store");
  return out;
}

export async function handleDownloadStreamRequest(
  request: Request,
  rawToken: string,
  options: DownloadStreamHandlerOptions = {},
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  }

  options.disableIdleTimeout?.(request);

  let decodedToken = rawToken;
  try {
    decodedToken = decodeURIComponent(rawToken);
  } catch {
    return Response.json(
      { code: "FORBIDDEN", message: "Malformed download token" },
      { status: 403 },
    );
  }

  const secret = options.secret ?? await getDownloadLinkSecret();
  const claims = verifyDownloadToken(decodedToken, secret, options.nowMs);
  if (!claims) {
    return Response.json(
      { code: "FORBIDDEN", message: "Download link is invalid or has expired" },
      { status: 403 },
    );
  }

  const reqUrl = new URL(request.url);
  let disposition: DownloadLinkDisposition = claims.disp;
  if (reqUrl.searchParams.get("download") === "1") disposition = "attachment";
  else if (reqUrl.searchParams.get("inline") === "1") disposition = "inline";

  const fetchImpl = options.fetchImpl ?? fetch;
  const withSession = options.withSession ?? defaultWithSession;

  const ac = new AbortController();
  if (request.signal.aborted) {
    ac.abort();
  } else {
    request.signal.addEventListener("abort", () => ac.abort(), { once: true });
  }

  try {
    let target = await resolveStreamDownloadTarget(claims.fid, {
      forceRefresh: false,
      nowMs: options.nowMs,
      fetchImpl,
      withSession,
    });

    let upstream = await fetchQuarkCdnStream(
      target,
      request,
      ac.signal,
      fetchImpl,
    );

    // Expired `__puus` triggers HTTP 412; expired `auth_key` or missing `__puus`
    // callback triggers HTTP 403. Coalesce a single session wake + flush and retry.
    if (upstream.status === 412 || upstream.status === 403) {
      log.info(
        `stream proxy received HTTP ${upstream.status} for fid=${claims.fid}; refreshing Quark session & URL`,
      );
      await upstream.body?.cancel();
      target = await resolveStreamDownloadTarget(claims.fid, {
        forceRefresh: true,
        nowMs: options.nowMs,
        fetchImpl,
        withSession,
      });
      upstream = await fetchQuarkCdnStream(
        target,
        request,
        ac.signal,
        fetchImpl,
      );
    }

    const outHeaders = buildDownstreamHeaders(upstream, target, disposition);
    if (request.method === "HEAD") {
      await upstream.body?.cancel();
      return new Response(null, {
        status: upstream.status,
        headers: outHeaders,
      });
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers: outHeaders,
    });
  } catch (error) {
    if (ac.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    if (error instanceof AppError) {
      return Response.json(
        { code: error.code, message: error.message },
        { status: error.status },
      );
    }
    if (isQuarkInputError(error)) {
      return Response.json(
        { code: "BAD_REQUEST", message: error.message },
        { status: 400 },
      );
    }
    if (isQuarkLoginError(error)) {
      return Response.json(
        {
          code: "UNAUTHORIZED",
          message: "Sign in to Quark with login_qr_code (GET /login/qrcode) and retry.",
        },
        { status: 401 },
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    log.warn(`stream proxy failed for fid=${claims.fid}: ${message}`);
    return Response.json(
      { code: "BAD_GATEWAY", message },
      { status: 502 },
    );
  }
}

export function createDownloadProxyApp(
  getServer: () => BunTimeoutCapableServer | null | undefined,
) {
  const handle = ({
    request,
    params,
  }: {
    request: Request;
    params: { token: string };
  }) =>
    handleDownloadStreamRequest(request, params.token, {
      disableIdleTimeout: (req) => getServer()?.timeout?.(req, 0),
    });

  return new Elysia({ name: "download-proxy" })
    .get("/dl/:token/:filename", handle, { detail: { hide: true } })
    .head("/dl/:token/:filename", handle, { detail: { hide: true } })
    .get("/dl/:token", handle, { detail: { hide: true } })
    .head("/dl/:token", handle, { detail: { hide: true } });
}
