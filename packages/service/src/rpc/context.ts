import { PUBLIC_BASE_URL, SERVER_PORT } from "@quark/config";

export interface RpcContext {
  readonly baseOrigin?: string;
}

/**
 * Derive the public base origin for absolute `/dl/:token/:filename` links.
 * `PUBLIC_BASE_URL` takes precedence; otherwise honor standard reverse-proxy
 * `X-Forwarded-Proto` / `X-Forwarded-Host` headers or the incoming request URL.
 */
export function resolveRequestBaseOrigin(request?: Request): string {
  if (PUBLIC_BASE_URL !== "") return PUBLIC_BASE_URL;

  if (request) {
    const fwdProto = request.headers.get("x-forwarded-proto")
      ?.split(",")[0]
      ?.trim()
      .toLowerCase();
    const fwdHost = (
      request.headers.get("x-forwarded-host") ??
      request.headers.get("host") ??
      ""
    )
      .split(",")[0]
      ?.trim();

    if (
      fwdHost &&
      !/[\s/\\@]/.test(fwdHost) &&
      (!fwdProto || fwdProto === "http" || fwdProto === "https")
    ) {
      let defaultProto = "http";
      try {
        defaultProto = new URL(request.url).protocol.replace(":", "") || "http";
      } catch {
        // use http
      }
      return `${fwdProto || defaultProto}://${fwdHost}`;
    }

    try {
      const parsed = new URL(request.url);
      if (parsed.origin && parsed.origin !== "null") return parsed.origin;
    } catch {
      // fall through
    }
  }

  return `http://localhost:${SERVER_PORT}`;
}
