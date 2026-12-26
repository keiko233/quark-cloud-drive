import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("headless mode reports running status, login state, and skips Wine launch on manager actions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quark-headless-status-"));
  const kvPath = join(dir, "kv.sqlite3");
  const script = `
    import { cookieStore, kvStore } from "@quark/drive";
    import { app } from "./packages/service/src/rpc/index.ts";
    import { saveRuntimeStatus, makeRuntimeStatus } from "./packages/service/src/monitor/status.ts";

    await kvStore.open();
    await cookieStore.setFromHeader("__pus=abc; __puus=def");
    // Persist a stale stopped snapshot to ensure GET /status still computes
    // login state directly in headless mode.
    await saveRuntimeStatus(makeRuntimeStatus({
      process: {
        state: "stopped",
        pid: null,
        alive: false,
        startedAt: null,
        cdpActivityAt: null,
        counts: { start: 0, stop: 0 },
      },
      login: "unknown",
      runningTasks: 0,
      tasksCheckedAt: Date.now(),
      queue: { running: false, current: null, queued: 0, total: 0 },
      idleForMs: 123,
      config: {
        enabled: true,
        checkIntervalMs: 10000,
        taskProbeIntervalMs: 300000,
        activityWindowMs: 60000,
        stopAfterMs: 300000,
        stopWhenLoggedOut: true,
        stopWhenUnhealthy: false,
      },
      lastCheckAt: Date.now(),
      nextCheckAt: Date.now() + 10000,
      lastDecision: null,
      lastReason: null,
      lastError: null,
    }));

    const call = async (path, method = "GET") => {
      const res = await app.handle(new Request("http://localhost:3000" + path, { method }));
      return { status: res.status, body: await res.json() };
    };

    const out = {
      status: await call("/status"),
      managerStatus: await call("/manager/status"),
      start: await call("/manager/start", "POST"),
      restart: await call("/manager/restart", "POST"),
      stop: await call("/manager/stop", "POST"),
    };
    console.log(JSON.stringify(out));
  `;

  try {
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        QUARK_MODE: "headless",
        QUARK_KV_PATH: kvPath,
        LAUNCH_SCRIPT: "/nonexistent/launch-quark.ts",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(code, stderr).toBe(0);
    const out = JSON.parse(stdout.trim().split("\n").pop()!);

    expect(out.status.status).toBe(200);
    expect(out.status.body.process.state).toBe("running");
    expect(out.status.body.process.alive).toBe(true);
    expect(out.status.body.login).toBe("logged_in");
    expect(out.status.body.healthScore).toBe(100);

    for (const key of ["managerStatus", "start", "restart", "stop"]) {
      expect(out[key].status).toBe(200);
      expect(out[key].body.state).toBe("running");
      expect(out[key].body.alive).toBe(true);
      expect(out[key].body.counts).toEqual({ start: 0, stop: 0 });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
