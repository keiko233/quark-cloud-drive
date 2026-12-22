import { describe, expect, test } from "bun:test";
import { vncApp } from "./vnc.ts";
import {
  isLoopbackVncHost,
  type SpawnedVncChild,
  VncProcessManager,
} from "./vnc-process.ts";

describe("noVNC surface", () => {
  test("serves the bundled client entry page", async () => {
    const response = await vncApp.handle(new Request("http://localhost/vnc/vnc_lite.html"));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toStartWith("text/html");
    const html = await response.text();
    expect(html).toContain('import("./core/rfb.js")');
    // RFB inserts its own canvas. A canvas target hides that child and leaves
    // the page black even after the VNC connection succeeds.
    expect(html).toContain('<div id="screen"></div>');
    expect(html).toContain("rfb.resizeSession = false");
  });

  test("serves noVNC core and vendor assets from the package", async () => {
    const core = await vncApp.handle(new Request("http://localhost/vnc/core/rfb.js"));
    const vendor = await vncApp.handle(
      new Request("http://localhost/vnc/vendor/pako/lib/zlib/inflate.js"),
    );

    expect(core.status).toBe(200);
    expect(core.headers.get("content-type")).toStartWith(
      "application/javascript",
    );
    expect(await core.text()).toContain("class RFB");
    expect(vendor.status).toBe(200);
    expect(await vendor.text()).toContain("inflate");
  });

  test("rejects paths outside the noVNC asset root", async () => {
    const response = await vncApp.handle(new Request("http://localhost/vnc/%2e%2e/package.json"));

    expect(response.status).toBe(404);
  });
});

describe("VncProcessManager", () => {
  test("identifies loopback VNC targets", () => {
    expect(isLoopbackVncHost("127.0.0.1")).toBe(true);
    expect(isLoopbackVncHost("localhost")).toBe(true);
    expect(isLoopbackVncHost("::1")).toBe(true);
    expect(isLoopbackVncHost("10.0.0.5")).toBe(false);
  });

  test("spawns x11vnc lazily, shares across concurrent viewers, and stops on idle", async () => {
    let listening = false;
    const spawnedCmds: string[][] = [];
    let killedSignals: Array<number | NodeJS.Signals | undefined> = [];
    let resolveExit!: (code: number | null) => void;

    const manager = new VncProcessManager({
      enabled: true,
      idleStopMs: 30,
      pollIntervalMs: 5,
      readyTimeoutMs: 500,
      display: ":0",
      x11vncBin: "x11vnc",
      probePort: async () => listening,
      spawnChild: (cmd): SpawnedVncChild => {
        spawnedCmds.push(cmd);
        const exited = new Promise<number | null>((res) => {
          resolveExit = res;
        });
        setTimeout(() => {
          listening = true;
        }, 10);
        return {
          pid: 4242,
          exited,
          kill(signal) {
            killedSignals.push(signal);
            listening = false;
            resolveExit(0);
          },
        };
      },
    });

    const [release1, release2] = await Promise.all([
      manager.acquire("127.0.0.1", 5900),
      manager.acquire("127.0.0.1", 5900),
    ]);

    expect(spawnedCmds.length).toBe(1);
    expect(spawnedCmds[0]).toContain("-noxdamage");
    expect(manager.viewerCount).toBe(2);
    expect(manager.isOwnedChildRunning).toBe(true);

    release1();
    expect(manager.viewerCount).toBe(1);
    await new Promise((r) => setTimeout(r, 45));
    // Still active because viewer 2 is connected.
    expect(manager.isOwnedChildRunning).toBe(true);

    release2();
    expect(manager.viewerCount).toBe(0);
    await new Promise((r) => setTimeout(r, 50));
    expect(killedSignals).toEqual(["SIGTERM"]);
    expect(manager.isOwnedChildRunning).toBe(false);
  });

  test("does not spawn when an external VNC listener is already bound", async () => {
    let spawns = 0;
    const manager = new VncProcessManager({
      enabled: true,
      idleStopMs: 10,
      probePort: async () => true,
      spawnChild: () => {
        spawns += 1;
        throw new Error("should not spawn");
      },
    });

    const release = await manager.acquire("127.0.0.1", 5900);
    expect(spawns).toBe(0);
    expect(manager.isOwnedChildRunning).toBe(false);
    release();
  });
});
