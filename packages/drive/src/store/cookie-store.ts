// Persistent `.quark.cn` Cookie Jar stored in SQLite (`kvStore`).
//
// Enables two workflows:
// 1. In `QUARK_MODE=wine`, logging in once automatically syncs cookies here so
//    operators can switch to `QUARK_MODE=headless` without re-authenticating.
// 2. In `QUARK_MODE=headless`, Bun's direct HTTP transport & native Range
//    downloader read/update cookies directly with zero Wine/Electron overhead.

import { QUARK_COOKIE } from "@quark/config";
import type { CdpCookie } from "../browser/cdp-client.ts";
import { kvStore } from "./kv.ts";

const COOKIE_JAR_KEY = "quark.cookieJar";

export const DEFAULT_QUARK_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "quark-cloud-drive/3.2.6 Chrome/100.0.4896.160 Electron/18.3.5.12-a038f7b798 " +
  "Safari/537.36 Channel/pckk_other_ch";

export interface PersistedCookieJar {
  cookies: Record<string, string>;
  userAgent: string;
  updatedAt: number;
}

/** Parse a `Cookie` header string (`a=1; b=2`) into a name -> value map. */
export function parseCookieString(raw: string): Record<string, string> {
  const cleaned = raw.trim().replace(/^cookie:\s*/i, "");
  const out: Record<string, string> = {};
  if (!cleaned) return out;
  for (const part of cleaned.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (name) out[name] = value;
  }
  return out;
}

/** Parse the `name=value` pair from one `Set-Cookie` header. */
export function parseSetCookiePair(
  header: string,
): { name: string; value: string; delete: boolean } | null {
  const segments = header.split(";").map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return null;
  const first = segments[0]!;
  const eq = first.indexOf("=");
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  const lowerAttrs = segments.slice(1).map((s) => s.toLowerCase());
  const isDeleted = value === "" ||
    lowerAttrs.some((a) => a === "max-age=0" || a.startsWith("max-age=-"));
  return { name, value, delete: isDeleted };
}

class QuarkCookieStore {
  private cookies: Record<string, string> = {};
  private userAgent = DEFAULT_QUARK_USER_AGENT;
  private updatedAt = 0;
  private loaded = false;

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const saved = await kvStore.getSetting<PersistedCookieJar>(COOKIE_JAR_KEY);
      if (saved && typeof saved === "object" && saved.cookies) {
        this.cookies = { ...saved.cookies };
        if (typeof saved.userAgent === "string" && saved.userAgent.trim()) {
          this.userAgent = saved.userAgent.trim();
        }
        this.updatedAt = typeof saved.updatedAt === "number" ? saved.updatedAt : Date.now();
      }
    } catch {
      // kvStore may not be open in unit tests
    }

    if (Object.keys(this.cookies).length === 0 && QUARK_COOKIE) {
      await this.setFromHeader(QUARK_COOKIE);
    }
  }

  getCookies(): Readonly<Record<string, string>> {
    return this.cookies;
  }

  getHeader(omitNames?: ReadonlySet<string>): string {
    const parts: string[] = [];
    for (const [name, value] of Object.entries(this.cookies)) {
      if (!value || omitNames?.has(name)) continue;
      parts.push(`${name}=${value}`);
    }
    return parts.join("; ");
  }

  getUserAgent(): string {
    return this.userAgent;
  }

  getUpdatedAt(): number {
    return this.updatedAt;
  }

  hasAuthCookies(): boolean {
    const keys = Object.keys(this.cookies);
    if (keys.length === 0) return false;
    return Boolean(
      this.cookies["__pus"] ||
        this.cookies["__puus"] ||
        this.cookies["__kp"] ||
        this.cookies["__kps"] ||
        keys.length >= 2,
    );
  }

  hasPuus(): boolean {
    return Boolean(this.cookies["__puus"]);
  }

  async setFromHeader(rawCookie: string, userAgent?: string): Promise<number> {
    const parsed = parseCookieString(rawCookie);
    this.cookies = parsed;
    if (userAgent && userAgent.trim()) {
      this.userAgent = userAgent.trim();
    }
    this.updatedAt = Date.now();
    this.loaded = true;
    await this.persist();
    return Object.keys(this.cookies).length;
  }

  async syncFromCdpCookies(
    cdpCookies: readonly CdpCookie[],
    userAgent?: string,
  ): Promise<void> {
    if (cdpCookies.length === 0) return;
    let changed = false;
    const next = { ...this.cookies };
    for (const cookie of cdpCookies) {
      if (!cookie.name || !cookie.value) continue;
      if (next[cookie.name] !== cookie.value) {
        next[cookie.name] = cookie.value;
        changed = true;
      }
    }
    if (userAgent && userAgent.trim() && userAgent.trim() !== this.userAgent) {
      this.userAgent = userAgent.trim();
      changed = true;
    }
    if (!changed) return;
    this.cookies = next;
    this.updatedAt = Date.now();
    this.loaded = true;
    await this.persist();
  }

  async mergeSetCookieHeaders(headers: readonly string[]): Promise<boolean> {
    if (headers.length === 0) return false;
    let changed = false;
    for (const raw of headers) {
      const parsed = parseSetCookiePair(raw);
      if (!parsed) continue;
      if (parsed.delete) {
        if (parsed.name in this.cookies) {
          delete this.cookies[parsed.name];
          changed = true;
        }
      } else if (this.cookies[parsed.name] !== parsed.value) {
        this.cookies[parsed.name] = parsed.value;
        changed = true;
      }
    }
    if (changed) {
      this.updatedAt = Date.now();
      await this.persist();
    }
    return changed;
  }

  async clear(): Promise<void> {
    this.cookies = {};
    this.updatedAt = 0;
    this.loaded = true;
    try {
      await kvStore.deleteSetting(COOKIE_JAR_KEY);
    } catch {
      // ignore when kvStore is closed in tests
    }
  }

  private async persist(): Promise<void> {
    try {
      await kvStore.setSetting(COOKIE_JAR_KEY, {
        cookies: this.cookies,
        userAgent: this.userAgent,
        updatedAt: this.updatedAt,
      } satisfies PersistedCookieJar);
    } catch {
      // ignore when kvStore is closed in unit tests
    }
  }
}

export const cookieStore = new QuarkCookieStore();
