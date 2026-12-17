// @quark/config — the single source of truth for runtime configuration.
//
// Every deployment knob the app reads is declared here, so there is exactly
// one place to look. Process env wins; a local `.env` fills the gaps -- the
// runtime loads it into `process.env` before this module is evaluated, so
// there is no dotenv layer of our own. Nothing in this module reads, copies,
// logs, or persists credentials.

import { statSync } from "node:fs";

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

export const RECONNECT_INTERVAL_MS = envInt("RECONNECT_INTERVAL_MS", 5_000);
export const CDP_READY_TIMEOUT_MS = envInt("CDP_READY_TIMEOUT_MS", 30_000);
export const CDP_READY_POLL_MS = envInt("CDP_READY_POLL_MS", 500);

// ── Wine/Electron process manager ───────────────────────────────────────────

/** Quark's own CDP port (inside the Wine prefix); the proxy fronts it. */
export const QUARK_CDP_PORT = envInt("QUARK_CDP_PORT", 9222);
export const CDP_PROXY_PORT = envInt("CDP_PROXY_PORT", 9223);
export const CDP_PROXY_BIND = env["CDP_PROXY_BIND"] ?? "0.0.0.0";
export const QUARK_AUTOSTART = envBool("QUARK_AUTOSTART", true);

export const WINE_USER = env["WINE_USER"] ?? "wineuser";
export const WINE_BIN = env["WINE_BIN"] ?? "/opt/deepin-wine8-stable/bin/wine";
export const WINESERVER_BIN = env["WINESERVER_BIN"] ??
  "/opt/deepin-wine8-stable/bin/wineserver";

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

export const QUARK_WINDOW_TITLE = env["QUARK_WINDOW_TITLE"] ?? "夸克网盘";
export const QUARK_PROCESS_PATTERNS = (env["QUARK_PROCESS_PATTERNS"] ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// ── Idle policy (owned by the service, executed by the manager) ─────────────

export const IDLE_MINIMIZE_AFTER_MS = envInt(
  "CLIENT_IDLE_MINIMIZE_AFTER_MS",
  120_000,
);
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
