import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { test } from "bun:test";
import { RuntimeConfigSchema } from "@quark/contract/schemas";
import {
  DEFAULT_RUNTIME_CONFIG,
  getRuntimeConfig,
  readEnvRuntimeConfigOverrides,
  resetRuntimeConfigBootState,
  updateRuntimeConfig,
} from "./config.ts";
import { kvStore } from "./kv.ts";

test("old guard lists do not reset other persisted runtime settings", () => {
  const previous = {
    ...DEFAULT_RUNTIME_CONFIG,
    stopAfterMs: 123_000,
    requireLoginFor: ["downloadFile", "importShareLink"],
  };
  const { requireLoginFor, ...expected } = previous;
  assertEquals(RuntimeConfigSchema.parse(previous), expected);
});

test("readEnvRuntimeConfigOverrides parses explicit idle env knobs", () => {
  const patch = readEnvRuntimeConfigOverrides({
    CLIENT_IDLE_MINIMIZE_AFTER_MS: "120000",
    CLIENT_IDLE_STOP_AFTER_MS: "300000",
    CLIENT_STOP_WHEN_LOGGED_OUT: "true",
    CLIENT_IDLE_CHECK_INTERVAL_MS: "",
  });
  assertEquals(patch, {
    minimizeAfterMs: 120_000,
    stopAfterMs: 300_000,
    stopWhenLoggedOut: true,
  });
});

test("boot env overrides reconcile persisted SQLite config once and preserve runtime PATCH", async () => {
  await kvStore.open();
  await kvStore.setSetting("runtime.config", {
    ...DEFAULT_RUNTIME_CONFIG,
    minimizeAfterMs: 600_000,
    stopAfterMs: 1_800_000,
    stopWhenLoggedOut: false,
  });

  const prevMin = process.env["CLIENT_IDLE_MINIMIZE_AFTER_MS"];
  const prevStop = process.env["CLIENT_IDLE_STOP_AFTER_MS"];
  const prevLoggedOut = process.env["CLIENT_STOP_WHEN_LOGGED_OUT"];
  try {
    process.env["CLIENT_IDLE_MINIMIZE_AFTER_MS"] = "120000";
    process.env["CLIENT_IDLE_STOP_AFTER_MS"] = "300000";
    process.env["CLIENT_STOP_WHEN_LOGGED_OUT"] = "1";
    resetRuntimeConfigBootState();

    const booted = await getRuntimeConfig();
    assertEquals(booted.minimizeAfterMs, 120_000);
    assertEquals(booted.stopAfterMs, 300_000);
    assertEquals(booted.stopWhenLoggedOut, true);

    const patched = await updateRuntimeConfig({ stopAfterMs: 450_000 });
    assertEquals(patched.stopAfterMs, 450_000);
    assertEquals((await getRuntimeConfig()).stopAfterMs, 450_000);
  } finally {
    if (prevMin === undefined) delete process.env["CLIENT_IDLE_MINIMIZE_AFTER_MS"];
    else process.env["CLIENT_IDLE_MINIMIZE_AFTER_MS"] = prevMin;
    if (prevStop === undefined) delete process.env["CLIENT_IDLE_STOP_AFTER_MS"];
    else process.env["CLIENT_IDLE_STOP_AFTER_MS"] = prevStop;
    if (prevLoggedOut === undefined) delete process.env["CLIENT_STOP_WHEN_LOGGED_OUT"];
    else process.env["CLIENT_STOP_WHEN_LOGGED_OUT"] = prevLoggedOut;
    resetRuntimeConfigBootState();
    await kvStore.deleteSetting("runtime.config");
  }
});
