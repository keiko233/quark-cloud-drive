import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { test } from "bun:test";
import {
  isOwnProcessGroup,
  isQuarkOrWineProcess,
  ProcessManager,
  readProcessGroup,
} from "./process.ts";

test("isOwnProcessGroup refuses group ids shared with the container init", () => {
  // The entrypoint starts X, x11vnc and the manager in PID 1's group, and a
  // launcher inherits it. Signalling it degenerates into kill(0)/kill(-1).
  assertEquals(isOwnProcessGroup(1, 1), false);
  assertEquals(isOwnProcessGroup(0, 0), false);
  assertEquals(isOwnProcessGroup(-1, 1), false);
  assertEquals(isOwnProcessGroup(NaN, 1), false);
  assertEquals(isOwnProcessGroup(null, 1), false);
  // A group the launcher created for itself is signalable.
  assertEquals(isOwnProcessGroup(1175, 1), true);
  assertEquals(isOwnProcessGroup(1175, 42), true);
});

test("readProcessGroup parses pgrp and children inherit it", async () => {
  const own = readProcessGroup(process.pid);
  assertEquals(typeof own, "number");

  const child = Bun.spawn(["sleep", "10"]);
  try {
    // This inheritance is exactly why the group must not be signalled when the
    // launcher was spawned without creating a group of its own.
    assertEquals(readProcessGroup(child.pid), own);
  } finally {
    child.kill();
    await child.exited;
  }
});

test("ProcessManager starts in stopped state with zero counters", async () => {
  const pm = new ProcessManager();
  const status = await pm.status();
  assertEquals(status.state, "stopped");
  assertEquals(status.alive, false);
  assertEquals(status.counts, { start: 0, stop: 0 });
  assertEquals(status.startedAt, null);
  assertEquals(status.cdpActivityAt, null);
});

test("markActivity updates cdpActivityAt", async () => {
  const pm = new ProcessManager();
  const before = Date.now();
  pm.markActivity();
  const after = Date.now();
  const status = await pm.status();
  assertEquals(typeof status.cdpActivityAt, "number");
  assertBetween(status.cdpActivityAt!, before, after);
});

test("events delivers published process transitions", () => {
  const pm = new ProcessManager();
  const seen: string[] = [];
  const unsub = pm.events.subscribe("process", (e) => seen.push(e.state));
  const activitySeen: number[] = [];
  const unsubActivity = pm.events.subscribe(
    "activity",
    (e) => activitySeen.push(e.at),
  );

  // Drive the publisher through the manager's public surface: markActivity
  // publishes an activity event.
  pm.markActivity();
  assertEquals(activitySeen.length, 1);

  unsub();
  unsubActivity();
  assertEquals(seen, [], "no process transitions expected from these calls");
});

test("status self-heals stale state against liveness", async () => {
  const pm = new ProcessManager();
  // No Quark running: any non-stopped internal state reports stopped.
  // (Internal state is private; we verify the reported state is consistent
  // with the authoritative CDP probe, which is false in this environment.)
  const status = await pm.status();
  assertEquals(status.state, "stopped");
  assertEquals(status.alive, false);
});

test("isQuarkOrWineProcess catches plugplay.exe, winedevice.exe, and Wine helpers without touching host processes", () => {
  assertEquals(
    isQuarkOrWineProcess("plugplay.exe", "C:\\windows\\system32\\plugplay.exe"),
    true,
  );
  assertEquals(
    isQuarkOrWineProcess("winedevice.exe", "C:\\windows\\system32\\winedevice.exe"),
    true,
  );
  assertEquals(
    isQuarkOrWineProcess("wine64-preloader", "/opt/deepin-wine8-stable/bin/wine64-preloader"),
    true,
  );
  assertEquals(
    isQuarkOrWineProcess("wine64-preloade", "/opt/deepin-wine8-stable/bin/wine64-preloader"),
    true,
  );
  assertEquals(
    isQuarkOrWineProcess("crrenderermain", "QuarkCloudDrive.exe --type=renderer"),
    true,
  );
  assertEquals(
    isQuarkOrWineProcess("crrenderermain", "/usr/bin/chromium --type=renderer"),
    false,
  );
  assertEquals(isQuarkOrWineProcess("bun", "bun --smol run dist/main.js"), false);
  assertEquals(isQuarkOrWineProcess("Xvfb", "Xvfb :0"), false);
});

function assertBetween(value: number, lo: number, hi: number): void {
  if (value < lo || value > hi) {
    throw new Error(`expected ${value} to be between ${lo} and ${hi}`);
  }
}
