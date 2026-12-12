import {
  type RuntimeConfig,
  type RuntimeConfigPatch,
  RuntimeConfigSchema,
} from "@quark/contract/schemas";
import {
  IDLE_CHECK_INTERVAL_MS,
  IDLE_MINIMIZE_AFTER_MS,
  IDLE_STOP_AFTER_MS,
  log,
} from "@quark/config";
import { kvStore } from "./kv.ts";

const CONFIG_KEY = "runtime.config";

function parseEnvInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : undefined;
}

function parseEnvBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

/**
 * Extract explicit environment overrides so operators updating `.env` or
 * `docker-compose.yaml` see their idle policy applied on container startup even
 * when `runtime.config` was already persisted in SQLite.
 */
export function readEnvRuntimeConfigOverrides(
  env: Record<string, string | undefined> = process.env,
): RuntimeConfigPatch {
  const patch: RuntimeConfigPatch = {};
  const enabled = parseEnvBool(env["CLIENT_IDLE_ENABLED"]);
  if (enabled !== undefined) patch.enabled = enabled;

  const checkIntervalMs = parseEnvInt(env["CLIENT_IDLE_CHECK_INTERVAL_MS"]);
  if (checkIntervalMs !== undefined) patch.checkIntervalMs = checkIntervalMs;

  const minimizeAfterMs = parseEnvInt(env["CLIENT_IDLE_MINIMIZE_AFTER_MS"]);
  if (minimizeAfterMs !== undefined) patch.minimizeAfterMs = minimizeAfterMs;

  const stopAfterMs = parseEnvInt(env["CLIENT_IDLE_STOP_AFTER_MS"]);
  if (stopAfterMs !== undefined) patch.stopAfterMs = stopAfterMs;

  const stopWhenLoggedOut = parseEnvBool(env["CLIENT_STOP_WHEN_LOGGED_OUT"]);
  if (stopWhenLoggedOut !== undefined) {
    patch.stopWhenLoggedOut = stopWhenLoggedOut;
  }

  const stopWhenUnhealthy = parseEnvBool(env["CLIENT_STOP_WHEN_UNHEALTHY"]);
  if (stopWhenUnhealthy !== undefined) {
    patch.stopWhenUnhealthy = stopWhenUnhealthy;
  }

  return patch;
}

export const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = {
  enabled: true,
  checkIntervalMs: IDLE_CHECK_INTERVAL_MS,
  taskProbeIntervalMs: 5 * 60_000,
  activityWindowMs: 30_000,
  minimizeAfterMs: IDLE_MINIMIZE_AFTER_MS,
  stopAfterMs: IDLE_STOP_AFTER_MS,
  stopWhenLoggedOut: parseEnvBool(process.env["CLIENT_STOP_WHEN_LOGGED_OUT"]) ??
    false,
  stopWhenUnhealthy: parseEnvBool(process.env["CLIENT_STOP_WHEN_UNHEALTHY"]) ??
    false,
};

let bootEnvReconciled = false;

/** Reset one-time boot env reconciliation state (intended for tests). */
export function resetRuntimeConfigBootState(): void {
  bootEnvReconciled = false;
}

function configsEqual(a: RuntimeConfig, b: RuntimeConfig): boolean {
  return a.enabled === b.enabled &&
    a.checkIntervalMs === b.checkIntervalMs &&
    a.taskProbeIntervalMs === b.taskProbeIntervalMs &&
    a.activityWindowMs === b.activityWindowMs &&
    a.minimizeAfterMs === b.minimizeAfterMs &&
    a.stopAfterMs === b.stopAfterMs &&
    a.stopWhenLoggedOut === b.stopWhenLoggedOut &&
    a.stopWhenUnhealthy === b.stopWhenUnhealthy;
}

export async function getRuntimeConfig(): Promise<RuntimeConfig> {
  const stored = await kvStore.getSetting<unknown>(CONFIG_KEY);
  const parsed = RuntimeConfigSchema.safeParse(stored);
  let base: RuntimeConfig;
  let shouldPersist = false;

  if (parsed.success) {
    base = parsed.data;
  } else {
    base = DEFAULT_RUNTIME_CONFIG;
    shouldPersist = true;
    if (stored !== null) {
      log.warn("invalid persisted runtime config; reset to defaults");
    }
  }

  if (!bootEnvReconciled) {
    bootEnvReconciled = true;
    const overrides = readEnvRuntimeConfigOverrides();
    if (Object.keys(overrides).length > 0) {
      const merged = RuntimeConfigSchema.safeParse({ ...base, ...overrides });
      if (merged.success && !configsEqual(base, merged.data)) {
        base = merged.data;
        shouldPersist = true;
      }
    }
  }

  if (shouldPersist) {
    await kvStore.setSetting(CONFIG_KEY, base);
  }
  return base;
}

export async function updateRuntimeConfig(
  patch: RuntimeConfigPatch,
): Promise<RuntimeConfig> {
  const current = await getRuntimeConfig();
  const next = RuntimeConfigSchema.parse({ ...current, ...patch });
  await kvStore.setSetting(CONFIG_KEY, next);
  log.info(`runtime config updated: ${JSON.stringify(next)}`);
  return next;
}
