// Native Bun HTTP transport for Quark cloud APIs (used in `QUARK_MODE=headless`).
//
// Sends requests directly from Bun using the persisted `.quark.cn` Cookie Jar
// and authentic Quark PC Electron headers, merging any rotated `Set-Cookie`
// values (such as `__puus`) back into `cookieStore`.

import {
  DEFAULT_QUARK_TIMEOUT_MS,
  QuarkApiError,
  type QuarkHttpResponse,
  type QuarkRequest,
  type QuarkTransport,
} from "./http.ts";
import { buildQuarkAuthFlushUrl } from "./download-api.ts";
import { buildQuarkUserInfoUrl } from "./user-info-api.ts";
import { cookieStore } from "../store/cookie-store.ts";

export interface DirectTransportOptions {
  fetchImpl?: typeof fetch;
  cookieHeader?: () => string;
  userAgent?: () => string;
  onSetCookies?: (headers: readonly string[]) => Promise<void> | void;
}

function readSetCookies(headers: Headers): string[] {
  const getter = (headers as Headers & { getSetCookie?: () => string[] })
    .getSetCookie;
  if (typeof getter === "function") {
    return getter.call(headers);
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

/** Create a direct Bun `fetch` transport backed by `cookieStore`. */
export function createDirectQuarkTransport(
  options: DirectTransportOptions = {},
): QuarkTransport {
  const fetchImpl = options.fetchImpl ?? fetch;
  const getCookie = options.cookieHeader ?? (() => cookieStore.getHeader());
  const getUa = options.userAgent ?? (() => cookieStore.getUserAgent());
  const onSetCookies = options.onSetCookies ??
    ((headers) => cookieStore.mergeSetCookieHeaders(headers).then(() => {}));

  return async (request: QuarkRequest): Promise<QuarkHttpResponse> => {
    const { method = "GET", url, body, timeoutMs = DEFAULT_QUARK_TIMEOUT_MS } =
      request;
    const headers: Record<string, string> = {
      accept: "application/json, text/plain, */*",
      "user-agent": getUa(),
      referer: "https://pan.quark.cn/",
      origin: "https://pan.quark.cn",
    };
    const cookie = getCookie();
    if (cookie) headers["cookie"] = cookie;
    if (body !== undefined) headers["content-type"] = "application/json";

    try {
      const response = await fetchImpl(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const setCookies = readSetCookies(response.headers);
      if (setCookies.length > 0) {
        await onSetCookies(setCookies);
      }
      return {
        status: response.status,
        text: await response.text(),
      };
    } catch (error) {
      if (error instanceof QuarkApiError) throw error;
      throw new QuarkApiError(
        `direct Quark request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
}

/**
 * Flush/rotate Quark's short-lived `__puus` cookie directly from Bun without
 * waking Electron. Falls back to calling member info without stale `__puus`.
 */
export async function flushDirectPuus(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const prevPuus = cookieStore.getCookies()["__puus"];

  const issue = async (url: string, omitPuus: boolean) => {
    const cookie = cookieStore.getHeader(omitPuus ? new Set(["__puus"]) : undefined);
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        accept: "application/json, text/plain, */*",
        "user-agent": cookieStore.getUserAgent(),
        referer: "https://pan.quark.cn/",
        origin: "https://pan.quark.cn",
        ...(cookie ? { cookie } : {}),
      },
      signal: AbortSignal.timeout(DEFAULT_QUARK_TIMEOUT_MS),
    });
    const setCookies = readSetCookies(response.headers);
    if (setCookies.length > 0) {
      await cookieStore.mergeSetCookieHeaders(setCookies);
    }
    await response.body?.cancel();
  };

  try {
    await issue(buildQuarkAuthFlushUrl(), false);
  } catch {
    // fall through to stage 2
  }
  const afterStage1 = cookieStore.getCookies()["__puus"];
  if (afterStage1 && afterStage1 !== prevPuus) return true;

  try {
    await issue(buildQuarkUserInfoUrl(), true);
  } catch {
    // best effort
  }
  const afterStage2 = cookieStore.getCookies()["__puus"];
  return Boolean(afterStage2 && afterStage2 !== prevPuus);
}
