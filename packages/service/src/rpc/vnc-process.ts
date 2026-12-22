// On-demand x11vnc process supervisor for `/vnc/ws`.
//
// Running `x11vnc -forever` 24/7 holds ~15–25 MiB of resident framebuffer/XDamage
// buffers and polls X11 even when nobody is viewing `/vnc`. When `VNC_ONDEMAND`
// is enabled and `VNC_URL` targets loopback, we probe the VNC TCP port first and
// spawn `x11vnc` lazily on the first viewer connection, tearing it down after
// `VNC_IDLE_STOP_MS` once the last viewer disconnects.

import { connect as netConnect } from "node:net";
import {
  log,
  VNC_DISPLAY,
  VNC_IDLE_STOP_MS,
  VNC_ONDEMAND,
  X11VNC_BIN,
} from "@quark/config";

export interface SpawnedVncChild {
  readonly pid: number;
  readonly exited: Promise<number | null>;
  kill(signal?: number | NodeJS.Signals): void;
}

export interface VncProcessManagerOptions {
  enabled?: boolean;
  idleStopMs?: number;
  readyTimeoutMs?: number;
  pollIntervalMs?: number;
  display?: string;
  x11vncBin?: string;
  probePort?: (hostname: string, port: number) => Promise<boolean>;
  spawnChild?: (cmd: string[]) => SpawnedVncChild;
}

export function isLoopbackVncHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]";
}

export function probeTcpPort(
  hostname: string,
  port: number,
  timeoutMs = 250,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = netConnect({ host: hostname, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function defaultSpawnChild(cmd: string[]): SpawnedVncChild {
  const proc = Bun.spawn(cmd, {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  return {
    pid: proc.pid,
    exited: proc.exited,
    kill: (signal) => proc.kill(signal),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class VncProcessManager {
  private readonly enabled: boolean;
  private readonly idleStopMs: number;
  private readonly readyTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly display: string;
  private readonly x11vncBin: string;
  private readonly probePort: (hostname: string, port: number) => Promise<boolean>;
  private readonly spawnChild: (cmd: string[]) => SpawnedVncChild;

  private activeViewers = 0;
  private child: SpawnedVncChild | null = null;
  private starting: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: VncProcessManagerOptions = {}) {
    this.enabled = options.enabled ?? VNC_ONDEMAND;
    this.idleStopMs = options.idleStopMs ?? VNC_IDLE_STOP_MS;
    this.readyTimeoutMs = options.readyTimeoutMs ?? 4_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 50;
    this.display = options.display ?? VNC_DISPLAY;
    this.x11vncBin = options.x11vncBin ?? X11VNC_BIN;
    this.probePort = options.probePort ?? ((h, p) => probeTcpPort(h, p));
    this.spawnChild = options.spawnChild ?? defaultSpawnChild;
  }

  get viewerCount(): number {
    return this.activeViewers;
  }

  get isOwnedChildRunning(): boolean {
    return this.child !== null;
  }

  async acquire(hostname: string, port: number): Promise<() => void> {
    this.activeViewers += 1;
    this.clearIdleTimer();

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.activeViewers = Math.max(0, this.activeViewers - 1);
      if (this.activeViewers === 0 && this.child !== null) {
        this.scheduleIdleStop();
      }
    };

    if (!this.enabled || !isLoopbackVncHost(hostname)) {
      return release;
    }

    try {
      await this.ensureListening(hostname, port);
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  dispose(): void {
    this.clearIdleTimer();
    this.stopOwnedChild();
  }

  /** Immediately stop any owned on-demand x11vnc process (e.g. when Quark stops). */
  async stopNow(): Promise<void> {
    this.clearIdleTimer();
    await this.stopOwnedChild();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleStop(): void {
    this.clearIdleTimer();
    if (this.idleStopMs <= 0) {
      this.stopOwnedChild();
      return;
    }
    const timer = setTimeout(() => {
      this.idleTimer = null;
      if (this.activeViewers === 0) {
        this.stopOwnedChild();
      }
    }, this.idleStopMs);
    timer.unref?.();
    this.idleTimer = timer;
  }

  private stopOwnedChild(): void {
    const child = this.child;
    if (!child) return;
    this.child = null;
    log.info(`[vnc] stopping idle on-demand x11vnc (pid ${child.pid})`);
    try {
      child.kill("SIGTERM");
    } catch {
      // process already exited
    }
  }

  private async ensureListening(hostname: string, port: number): Promise<void> {
    if (this.starting) {
      await this.starting;
      return;
    }
    const task = this.startIfNeeded(hostname, port);
    this.starting = task;
    try {
      await task;
    } finally {
      if (this.starting === task) {
        this.starting = null;
      }
    }
  }

  private async startIfNeeded(hostname: string, port: number): Promise<void> {
    if (await this.probePort(hostname, port)) {
      return;
    }

    const args = [
      this.x11vncBin,
      "-display",
      this.display,
      "-forever",
      "-shared",
      "-nopw",
      "-localhost",
      "-rfbport",
      String(port),
      "-cursor",
      "most",
      "-noxdamage",
      "-quiet",
    ];
    log.info(`[vnc] spawning on-demand x11vnc on ${hostname}:${port} (display ${this.display})`);
    const child = this.spawnChild(args);
    this.child = child;
    let exitedEarly = false;
    void child.exited.then(() => {
      exitedEarly = true;
      if (this.child === child) {
        this.child = null;
      }
    });

    const deadline = Date.now() + this.readyTimeoutMs;
    while (Date.now() < deadline) {
      if (await this.probePort(hostname, port)) {
        return;
      }
      if (exitedEarly) {
        throw new Error(`x11vnc exited before binding ${hostname}:${port}`);
      }
      await sleep(this.pollIntervalMs);
    }

    if (this.child === child) {
      this.stopOwnedChild();
    }
    throw new Error(`timed out waiting for x11vnc on ${hostname}:${port}`);
  }
}

export const vncProcessManager = new VncProcessManager();
