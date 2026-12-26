// @quark/config — the single source of truth for runtime configuration.
//
// Every deployment knob the app reads is declared here, so there is exactly
// one place to look. Process env wins; a local `.env` fills the gaps -- the
// runtime loads it into `process.env` before this module is evaluated, so
// there is no dotenv layer of our own. Nothing in this module reads, copies,
// logs, or persists credentials.

import { statSync } from "node:fs";
import { posix } from "node:path";

const env = process.env;

function envInt(name: string, def: number): number {
  const v = env[name];
  if (v === undefined || v === "") return def;
  const n = Number(v);
  return Number.isNaN(n) ? def : n;
}

function envBool(name: string, def: boolean): boolean {
  const v = env[name];
  if (v === undefined || v === "") return def;
  return ["1", "true", "yes", "on"].includes(v.trim().toLowerCase());
}

// ── API surface ─────────────────────────────────────────────────────────────

/** Public REST/MCP/VNC port. */
export const SERVER_PORT = envInt("SERVER_PORT", 3000);

/**
 * Optional externally reachable origin (e.g. `https://quark.example.com`) used
 * when minting absolute `/dl/:token/:filename` streaming URLs. Empty derives
 * the origin from forwarded/request headers, falling back to localhost.
 */
export const PUBLIC_BASE_URL = (env["PUBLIC_BASE_URL"] ?? "").trim().replace(
  /\/+$/,
  "",
);

/**
 * Optional HMAC signing secret for `/dl/:token/:filename` capability tokens.
 * When unset, `@quark/drive` generates and persists a random 32-byte secret in
 * SQLite (`app_kv.settings`) so links survive container restarts.
 */
export const QUARK_LINK_SECRET = (env["QUARK_LINK_SECRET"] ?? "").trim();

/** Default lifetime (seconds) for signed `/dl/:token/:filename` stream links. */
export const QUARK_LINK_TTL_SECONDS = Math.min(
  7 * 86_400,
  Math.max(60, envInt("QUARK_LINK_TTL_SECONDS", 3_600)),
);

// ── Download mount targets ──────────────────────────────────────────────────

/**
 * Unix path of the primary Quark Downloads folder inside the container
 * (exported by `run-quark.ts`; optional in host-only dev/tests).
 */
export const QUARK_DOWNLOADS_DIR = (env["QUARK_DOWNLOADS_DIR"] ?? "").trim();

/** Raw comma/semicolon-separated extra allowlisted download directories. */
export const QUARK_DOWNLOAD_DIRS = (env["QUARK_DOWNLOAD_DIRS"] ?? "").trim();

/** Deterministic Wine drive letters available for extra download mounts. */
export const WINE_EXTRA_DRIVE_LETTERS = [
  "m",
  "n",
  "o",
  "p",
  "q",
  "r",
  "s",
  "t",
  "u",
  "v",
  "w",
  "x",
  "y",
  "d",
  "e",
  "f",
  "g",
  "h",
  "i",
  "j",
  "k",
  "l",
] as const;

export interface DownloadMountSpec {
  readonly alias: string;
  readonly unixRoot: string;
  readonly driveLetter: string;
  readonly wineRoot: string;
}

const MOUNT_ALIAS_PATTERN = /^[A-Za-z0-9._-]+$/;
const WIN32_RESERVED_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/**
 * Parse `QUARK_DOWNLOAD_DIRS` (`media=/media,archive=/mnt/archive` or
 * `/media,/mnt/archive`) into validated mount specs with deterministic Wine
 * drive letters (`m:`..`y:`, `d:`..`l:`).
 */
export function parseDownloadMountSpecs(
  raw = QUARK_DOWNLOAD_DIRS,
): DownloadMountSpec[] {
  const trimmed = raw.trim();
  if (trimmed === "") return [];

  const entries = trimmed
    .split(/[,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);

  const specs: DownloadMountSpec[] = [];
  const seenAliases = new Set<string>(["downloads"]);
  const seenRoots = new Set<string>();

  for (const entry of entries) {
    const eq = entry.indexOf("=");
    let rawAlias: string;
    let rawPath: string;
    if (eq === -1) {
      rawPath = entry;
      rawAlias = "";
    } else {
      rawAlias = entry.slice(0, eq).trim();
      rawPath = entry.slice(eq + 1).trim();
    }

    if (!rawPath.startsWith("/")) {
      throw new Error(
        `QUARK_DOWNLOAD_DIRS entry "${entry}" must use an absolute Unix path`,
      );
    }
    const unixRoot = posix.resolve(rawPath);
    if (unixRoot === "/") {
      throw new Error(
        `QUARK_DOWNLOAD_DIRS entry "${entry}" cannot expose the container root "/"`,
      );
    }

    const alias = rawAlias || posix.basename(unixRoot);
    if (
      !alias ||
      !MOUNT_ALIAS_PATTERN.test(alias) ||
      alias === "." ||
      alias === ".." ||
      WIN32_RESERVED_DEVICE.test(alias)
    ) {
      throw new Error(
        `QUARK_DOWNLOAD_DIRS entry "${entry}" has an invalid mount alias "${alias}"`,
      );
    }
    const aliasKey = alias.toLowerCase();
    if (seenAliases.has(aliasKey)) {
      throw new Error(
        `QUARK_DOWNLOAD_DIRS defines duplicate or reserved alias "${alias}"`,
      );
    }
    if (seenRoots.has(unixRoot)) {
      throw new Error(
        `QUARK_DOWNLOAD_DIRS maps "${unixRoot}" more than once`,
      );
    }
    if (specs.length >= WINE_EXTRA_DRIVE_LETTERS.length) {
      throw new Error(
        `QUARK_DOWNLOAD_DIRS exceeds maximum of ${WINE_EXTRA_DRIVE_LETTERS.length} extra mounts`,
      );
    }

    const driveLetter = WINE_EXTRA_DRIVE_LETTERS[specs.length]!;
    seenAliases.add(aliasKey);
    seenRoots.add(unixRoot);
    specs.push({
      alias,
      unixRoot,
      driveLetter,
      wineRoot: `${driveLetter.toUpperCase()}:\\`,
    });
  }

  return specs;
}

// ── Quark renderer transport ────────────────────────────────────────────────

/** Internal Quark CDP endpoint; bypass the diagnostic proxy. */
export const CDP_URL = env["CDP_URL"] ?? `http://127.0.0.1:${envInt("QUARK_CDP_PORT", 9222)}`;

/** Raw VNC endpoint (x11vnc); the noVNC page proxies to it. */
export const VNC_URL = env["VNC_URL"] ?? "http://127.0.0.1:5900";
/** Spawn local x11vnc lazily when `/vnc/ws` clients connect, and stop on idle. */
export const VNC_ONDEMAND = envBool("VNC_ONDEMAND", true);
/** How long to keep an on-demand x11vnc process alive after the last viewer disconnects. */
export const VNC_IDLE_STOP_MS = envInt("VNC_IDLE_STOP_MS", 60_000);
/** Binary and X11 display used when spawning on-demand x11vnc. */
export const X11VNC_BIN = env["X11VNC_BIN"] ?? "x11vnc";
export const VNC_DISPLAY = env["DISPLAY"] ?? ":0";
/**
 * Optional override for the noVNC client assets. Empty (the default) serves the
 * bundled `@novnc/novnc` package; set it to use a distro package or a custom
 * build at that path instead.
 */
export const NOVNC_STATIC_DIR = env["NOVNC_STATIC_DIR"] ?? "";

/**
 * Optional override for the built WebUI static assets served at `/webui`.
 * Empty (the default) checks `/opt/quark-app/webui` and `<cwd>/web/dist`.
 */
export const WEBUI_STATIC_DIR = env["WEBUI_STATIC_DIR"] ?? "";

export const RECONNECT_INTERVAL_MS = envInt("RECONNECT_INTERVAL_MS", 5_000);
export const CDP_READY_TIMEOUT_MS = envInt("CDP_READY_TIMEOUT_MS", 30_000);
export const CDP_READY_POLL_MS = envInt("CDP_READY_POLL_MS", 500);

// ── Wine/Electron process manager ───────────────────────────────────────────

/** Quark's own CDP port (inside the Wine prefix); the proxy fronts it. */
export const QUARK_CDP_PORT = envInt("QUARK_CDP_PORT", 9222);
export const CDP_PROXY_PORT = envInt("CDP_PROXY_PORT", 9223);
export const CDP_PROXY_BIND = env["CDP_PROXY_BIND"] ?? "0.0.0.0";
export type QuarkMode = "wine" | "headless";
/** Runtime mode: `wine` (default) or experimental pure-Bun `headless` (zero Wine/Xvfb). */
export const QUARK_MODE: QuarkMode =
  (env["QUARK_MODE"] ?? "wine").trim().toLowerCase() === "headless"
    ? "headless"
    : "wine";
export const IS_HEADLESS_MODE = QUARK_MODE === "headless";
/** Optional initial `.quark.cn` Cookie header for zero-touch `QUARK_MODE=headless` boot. */
export const QUARK_COOKIE = (env["QUARK_COOKIE"] ?? "").trim();
/** Maximum concurrent HTTP Range connections per file in `QUARK_MODE=headless` (1..16). */
export const QUARK_HEADLESS_CONCURRENCY = Math.min(
  16,
  Math.max(1, Math.trunc(envInt("QUARK_HEADLESS_CONCURRENCY", 4))),
);

export const QUARK_AUTOSTART = envBool("QUARK_AUTOSTART", !IS_HEADLESS_MODE);

export const WINE_USER = env["WINE_USER"] ?? "wineuser";
export const WINEPREFIX = env["WINEPREFIX"] ?? "/opt/spark-bottle";
export const QUARK_DATA_DIR = (env["QUARK_DATA_DIR"] ?? "").trim();
export const WINE_BIN = env["WINE_BIN"] ?? "/opt/deepin-wine8-stable/bin/wine";
export const WINESERVER_BIN = env["WINESERVER_BIN"] ??
  "/opt/deepin-wine8-stable/bin/wineserver";
export const QUARK_DISPLAY = (env["QUARK_DISPLAY"] ?? "xvfb").trim().toLowerCase();
/** Spawn Xvfb lazily with Quark and tear it down on stop so Xvfb RSS drops to 0. */
export const XVFB_ONDEMAND = envBool("XVFB_ONDEMAND", true);
export const XVFB_SCREEN = env["XVFB_SCREEN"] ?? "800x600x16";

/**
 * Launch script resolution: an explicit LAUNCH_SCRIPT wins; otherwise the
 * first existing candidate is used so bare dev runs find the repo's
 * `app/scripts/launch-quark.ts` (the image installs the scripts under
 * /opt/quark-app/app/scripts).
 */
function resolveLaunchScript(): string {
  const override = env["LAUNCH_SCRIPT"];
  if (override) return override;
  for (
    const candidate of [
      "/opt/quark-app/app/scripts/launch-quark.ts",
      "./app/scripts/launch-quark.ts",
      "app/scripts/launch-quark.ts",
      "./scripts/launch-quark.ts",
    ]
  ) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not present — try the next candidate
    }
  }
  return "/opt/quark-app/app/scripts/launch-quark.ts";
}

export const LAUNCH_SCRIPT = resolveLaunchScript();

export const QUARK_PROCESS_PATTERNS = (env["QUARK_PROCESS_PATTERNS"] ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// ── Idle policy (owned by the service, executed by the manager) ─────────────

export const IDLE_STOP_AFTER_MS = envInt(
  "CLIENT_IDLE_STOP_AFTER_MS",
  300_000,
);
export const IDLE_CHECK_INTERVAL_MS = envInt(
  "CLIENT_IDLE_CHECK_INTERVAL_MS",
  15_000,
);

// ── Operation queue ─────────────────────────────────────────────────────────

export const QUEUE_OPERATION_TIMEOUT_MS = envInt(
  "QUEUE_OPERATION_TIMEOUT_MS",
  60_000,
);
export const QUEUE_MAX_WAITING = envInt("QUEUE_MAX_WAITING", 100);

// ── Persistence ─────────────────────────────────────────────────────────────

/** KV store (task/download history + runtime settings) SQLite path. */
export const KV_PATH = env["QUARK_KV_PATH"] ??
  env["CLIENT_KV_PATH"] ??
  "./data/kv.sqlite3";

// ── Logging ─────────────────────────────────────────────────────────────────

export type LogLevel =
  | "trace"
  | "debug"
  | "info"
  | "warn"
  | "error"
  | "silent";

const LOG_LEVELS: LogLevel[] = [
  "trace",
  "debug",
  "info",
  "warn",
  "error",
  "silent",
];

const configuredLogLevel = (env["LOG_LEVEL"] ?? "info").trim().toLowerCase();
export const LOG_LEVEL: LogLevel =
  LOG_LEVELS.includes(configuredLogLevel as LogLevel)
    ? (configuredLogLevel as LogLevel)
    : "info";
