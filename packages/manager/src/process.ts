// ProcessManager — the thin process abstraction for @quark/manager.
//
// Owns ONLY process lifecycle. All idle/sleep policy lives in @quark/service;
// this module deliberately has no CPU sampling, no idle timer, and no
// "re-adoption" heuristics beyond what's needed to stay authoritative about
// liveness.
//
// Liveness is TCP-probe of the CDP port — the only signal that survives the
// spark runtime where the `wine start.exe /Unix LNK` launcher exits early
// while Chromium keeps serving.

import { EventPublisher } from "@quark/config";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { connect as netConnect } from "node:net";
import type { ProcessState, ServerStatus } from "@quark/contract/schemas";
import {
  IS_HEADLESS_MODE,
  LAUNCH_SCRIPT,
  log,
  QUARK_CDP_PORT,
  QUARK_DATA_DIR,
  QUARK_DISPLAY,
  VNC_DISPLAY,
  WINE_USER,
  WINEPREFIX,
  WINESERVER_BIN,
  XVFB_ONDEMAND,
  XVFB_SCREEN,
} from "@quark/config";
import { reclaimAfterQuarkStop } from "./memory-reclaim.ts";

const DISPLAY_SOCKET = "/tmp/.X11-unix/X0";

const QUARK_HOST = "127.0.0.1";

// After a spawn the launch script (wine start.exe /Unix LNK) exits early while
// Chromium keeps booting, so the CDP port only opens seconds later. Treat a
// recent spawn as "starting" — a concurrent /start (e.g. the client's
// wake-on-connect while Quark is still booting) must not spawn a second
// instance that would fight over the shared WINEPREFIX / single-instance app.
const START_GRACE_MS = 60_000;

// Prefixes that uniquely identify a Wine/Quark process via `/proc/<pid>/comm`.
// Matching by prefix handles both `.exe` suffixes (`plugplay.exe`,
// `winedevice.exe`) and Linux's 15-byte `/proc/<pid>/comm` truncation.
const WINE_NAME_PREFIXES = [
  "quarkclouddrive",
  "quark_cloud_dri",
  "wineserver",
  "winedevice",
  "winemenubuilder",
  "services.exe",
  "plugplay",
  "svchost.exe",
  "explorer.exe",
  "rpcss.exe",
  "rundll32",
  "iexplore",
  "wineboot",
  "wine-preloader",
  // Linux truncates /proc/<pid>/comm to 15 bytes ("wine64-preloader" -> "wine64-preloade").
  "wine64-preloade",
  "conhost.exe",
  "start.exe",
  "tabtip.exe",
  "crashpad",
];

// Chromium thread/process names require cmdline to mention "quark" (defense in depth).
const CHROMIUM_PATTERNS = [
  "crbrowsermain",
  "crgpumain",
  "crutilitymain",
  "crrenderermain",
];

/**
 * Determine whether a Linux process (`/proc/<pid>/comm` + `cmdline`) belongs
 * to the managed Quark/Wine session.
 */
export function isQuarkOrWineProcess(
  comm: string,
  cmdline: string,
  extraPatterns: readonly string[] = [],
): boolean {
  const name = comm.trim().toLowerCase();
  if (!name) return false;
  if (WINE_NAME_PREFIXES.some((prefix) => name === prefix || name.startsWith(prefix))) {
    return true;
  }
  const cmdLower = cmdline.toLowerCase();
  if (CHROMIUM_PATTERNS.some((p) => name.includes(p)) && cmdLower.includes("quark")) {
    return true;
  }
  if (
    extraPatterns.some((p) => p && name.includes(p.toLowerCase())) &&
    cmdLower.includes("quark")
  ) {
    return true;
  }
  return false;
}

type ProcessEvents = {
  process: { state: ProcessState };
  activity: { at: number };
};

export class ProcessManager {
  readonly events = new EventPublisher<ProcessEvents>();

  private state: ProcessState = "stopped";
  private proc: Bun.Subprocess | null = null;
  private xvfbProc: Bun.Subprocess | null = null;
  private pgid: number | null = null;
  private startedAt: number | null = null;
  private lastCdpActivity: number | null = null;
  private lastLaunchAt: number | null = null;
  private counts = { start: 0, stop: 0 };
  private readonly stopHooks = new Set<() => void | Promise<void>>();

  private readonly extraPatterns: string[];
  private readonly headless: boolean;

  constructor(opts: { extraProcessPatterns?: string[]; headless?: boolean } = {}) {
    this.extraPatterns = [...(opts.extraProcessPatterns ?? [])];
    this.headless = opts.headless ?? IS_HEADLESS_MODE;
    if (this.headless) {
      this.state = "running";
      this.startedAt = Date.now();
    }
  }

  /** Register a cleanup callback invoked after Quark stops (manual or idle). */
  onStop(hook: () => void | Promise<void>): () => void {
    this.stopHooks.add(hook);
    return () => {
      this.stopHooks.delete(hook);
    };
  }

  private setState(next: ProcessState): void {
    if (this.state === next) return;
    log.info(`state ${this.state} → ${next}`);
    this.state = next;
    this.events.publish("process", { state: next });
  }

  /** Record CDP traffic (called by the proxy). */
  markActivity(): void {
    this.lastCdpActivity = Date.now();
    this.events.publish("activity", { at: this.lastCdpActivity });
  }

  // ── liveness ───────────────────────────────────────────────────────────────

  /** Authoritative check: is Chromium accepting CDP on the CDP port? */
  async chromiumListening(): Promise<boolean> {
    return await new Promise<boolean>((resolve) => {
      const socket = netConnect({ host: QUARK_HOST, port: QUARK_CDP_PORT });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => {
        socket.destroy();
        resolve(false);
      });
    });
  }

  private async isProcAlive(): Promise<boolean> {
    // `exitCode` is null while the child is still running: the same question
    // the Deno version asked of `child.status`, without waiting for the exit.
    if (this.proc && this.proc.exitCode === null) return true;
    return this.chromiumListening();
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  /** True when the launch script exists on this host (Quark can actually start). */
  launchScriptAvailable(): boolean {
    try {
      return statSync(LAUNCH_SCRIPT).isFile();
    } catch {
      return false;
    }
  }

  // Startup, explicit controls and idle policy can arrive concurrently.
  // Serialize the transitions so restart is atomic with respect to start/stop.
  private transition: Promise<unknown> = Promise.resolve();

  private serialize(run: () => Promise<ServerStatus>): Promise<ServerStatus> {
    const next = this.transition.then(run);
    this.transition = next.catch(() => {});
    return next;
  }

  start(): Promise<ServerStatus> {
    return this.serialize(() => this.startProcess());
  }

  stop(): Promise<ServerStatus> {
    return this.serialize(() => this.stopProcess());
  }

  restart(): Promise<ServerStatus> {
    if (this.headless) {
      return this.status();
    }
    return this.serialize(async () => {
      await this.stopProcess();
      return this.startProcess();
    });
  }

  private async startProcess(): Promise<ServerStatus> {
    if (this.headless) {
      return this.status();
    }
    if (await this.isProcAlive()) {
      if (this.state === "starting" && !(await this.chromiumListening())) {
        return this.status();
      }
      if (this.state !== "running") {
        this.setState("running");
      }
      return this.status();
    }

    if (!this.launchScriptAvailable()) {
      throw new Error(
        `launch script not found at "${LAUNCH_SCRIPT}" — Quark cannot be started on this host. ` +
          "Install it, set LAUNCH_SCRIPT to the real script, or run with QUARK_AUTOSTART=false.",
      );
    }

    // A launch is already in progress (Chromium still booting, CDP port not
    // yet open). Don't spawn a second instance.
    if (
      this.lastLaunchAt !== null &&
      Date.now() - this.lastLaunchAt < START_GRACE_MS
    ) {
      log.debug(
        `start: launch ${Date.now() - this.lastLaunchAt}ms ago still within ` +
          "grace window — not relaunching",
      );
      if (this.state !== "running") {
        this.setState("starting");
      }
      return this.status();
    }

    log.info("starting Quark via launch script");
    this.setState("starting");
    await this.ensureXvfbRunning();
    const cmd = this.buildLaunchCommand();
    let proc: Bun.Subprocess;
    let stderrDone: Promise<string>;
    try {
      proc = Bun.spawn([cmd.command, ...cmd.args], {
        env: { ...process.env, ...cmd.env },
        stdout: "ignore",
        stderr: "pipe",
      });
      this.proc = proc;
      stderrDone = this.logLauncherExit(proc);
    } catch (e) {
      this.proc = null;
      this.pgid = null;
      this.lastLaunchAt = null;
      this.startedAt = null;
      await this.stopOwnedXvfb();
      this.setState("stopped");
      throw new Error(
        `launch-quark failed: ${e instanceof Error ? e.message : e}`,
      );
    }

    // Detect immediate launch failures (for example missing EXE/env) before
    // arming the 60s startup grace window or leaving an orphaned Xvfb behind.
    const earlyExit = await Promise.race([
      proc.exited.then((code) => ({ exited: true as const, code })),
      sleep(200).then(() => ({ exited: false as const, code: null })),
    ]);
    if (earlyExit.exited && earlyExit.code !== 0) {
      const detail = (await Promise.race([
        stderrDone,
        sleep(200).then(() => ""),
      ])).trim();
      this.proc = null;
      this.pgid = null;
      this.lastLaunchAt = null;
      this.startedAt = null;
      await this.stopOwnedXvfb();
      this.setState("stopped");
      throw new Error(
        `launch script exited with code ${earlyExit.code}${detail ? `: ${detail}` : ""}`,
      );
    }

    // Capture the pgid (retry briefly — the kernel may not register the new
    // session leader immediately).
    this.pgid = null;
    for (let i = 0; i < 20; i++) {
      const gid = this.resolvePgid();
      if (gid !== null) {
        this.pgid = gid;
        break;
      }
      await sleep(50);
    }

    this.startedAt = Date.now();
    this.lastLaunchAt = Date.now();
    this.counts.start++;
    log.info(`Quark started (pid=${proc.pid} pgid=${this.pgid})`);
    return this.status();
  }

  private async stopProcess(): Promise<ServerStatus> {
    if (this.headless) {
      log.info("headless mode active: ignoring Wine client stop request");
      return this.status();
    }
    log.info("stopping Quark");
    const candidate = this.pgid ??
      (this.proc ? readProcessGroup(this.proc.pid) : null);
    const targetPgid =
      isOwnProcessGroup(candidate, readProcessGroup(process.pid))
        ? candidate
        : null;
    if (candidate !== null && targetPgid === null) {
      // The launcher inherited the container's group instead of creating its
      // own. `kill(-pgid)` would then mean `kill(0)`/`kill(-1)` and take out
      // the X server, x11vnc and everything else the entrypoint started, so
      // Quark could never start again. Stage 2/3 below still stop Quark.
      log.warn(
        `not signalling process group ${candidate}: it is not owned by the ` +
          "launcher (shared with the container init); using by-name kills only",
      );
    }

    // Stage 1: ask wineserver to cleanly terminate every connected Wine process
    // (including plugplay.exe / winedevice.exe / services.exe) BEFORE killing
    // wineserver itself.
    await this.wineserverK();

    // Stage 2: process-group + by-name SIGTERM for any remaining processes.
    if (targetPgid !== null) {
      try {
        process.kill(-targetPgid, "SIGTERM");
      } catch {
        // group may already be gone
      }
    }
    await this.killByName("SIGTERM");

    // Wait up to 4s for everything to drain.
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (!(await this.quarkProcessesAlive())) break;
      await sleep(150);
    }

    // Stage 3: force-kill any stubborn stragglers, then final wineserver sweep.
    if (targetPgid !== null) {
      try {
        process.kill(-targetPgid, "SIGKILL");
      } catch {
        // ignore
      }
    }
    await this.killByName("SIGKILL");
    await this.wineserverK();

    // Tear down on-demand Xvfb so its ~18 MiB RSS drops to 0 while stopped.
    await this.stopOwnedXvfb();

    this.proc = null;
    this.pgid = null;
    this.startedAt = null;
    this.lastLaunchAt = null;
    this.counts.stop++;
    this.setState("stopped");

    for (const hook of this.stopHooks) {
      try {
        await hook();
      } catch (error) {
        log.warn(`onStop cleanup hook failed: ${error}`);
      }
    }

    // Evict active_file page cache for Wine/Quark binaries and trim JSC + glibc.
    const reclaimRoots = [
      process.env["WINEPREFIX"] || WINEPREFIX,
      "/opt/deepin-wine8-stable",
      process.env["QUARK_DATA_DIR"] || QUARK_DATA_DIR,
    ].filter(Boolean);
    const reclaimed = reclaimAfterQuarkStop(reclaimRoots);
    if (reclaimed.evictedFiles > 0) {
      const mib = (reclaimed.evictedBytes / (1024 * 1024)).toFixed(1);
      log.debug(
        `reclaimed ${reclaimed.evictedFiles} cached Wine/Quark files (${mib} MiB, malloc_trim=${reclaimed.trimmed})`,
      );
    }

    return this.status();
  }

  async status(): Promise<ServerStatus> {
    if (this.headless) {
      return {
        state: "running",
        pid: process.pid,
        alive: true,
        startedAt: this.startedAt,
        cdpActivityAt: this.lastCdpActivity,
        counts: { ...this.counts },
      };
    }

    // `alive` is the externally useful readiness signal, not merely the
    // launcher PID. The launcher may remain alive (or may have exited early)
    // while Chromium/CDP is unavailable.
    const alive = await this.chromiumListening();
    // Self-heal stale state in both directions against the authoritative
    // liveness signal (but don't rewrite internal state from a mere /status
    // call — leave the write to the lifecycle methods / idle client).
    let reported: ProcessState = this.state;
    if (alive && this.state === "stopped") reported = "running";
    else if (
      alive && this.state === "starting"
    ) {
      // The launcher can exit before Chromium is ready. Promote the explicit
      // startup phase once CDP is accepting connections so callers can safely
      // distinguish a booting instance from a usable one.
      this.setState("running");
      reported = "running";
    } else if (
      !alive && this.lastLaunchAt !== null &&
      Date.now() - this.lastLaunchAt < START_GRACE_MS
    ) {
      reported = "starting";
    } else if (!alive && this.state !== "stopped") reported = "stopped";

    return {
      state: reported,
      pid: this.proc?.pid ?? null,
      alive,
      startedAt: this.startedAt,
      cdpActivityAt: this.lastCdpActivity,
      counts: { ...this.counts },
    };
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private buildLaunchCommand(): {
    command: string;
    args: string[];
    env: Record<string, string | undefined>;
  } {
    const isRoot = (process.getuid?.() ?? -1) === 0;
    const env: Record<string, string | undefined> = { ...process.env };
    const isTypeScript = LAUNCH_SCRIPT.endsWith(".ts");
    const quotedLauncher = shellQuote(LAUNCH_SCRIPT);
    const launchCommand = isTypeScript
      ? `${shellQuote(process.execPath)} run ${quotedLauncher}`
      : quotedLauncher;

    if (isRoot) {
      return {
        command: "su",
        args: ["-s", "/bin/bash", WINE_USER, "-c", `exec ${launchCommand}`],
        env,
      };
    }
    if (isTypeScript) {
      return {
        command: process.execPath,
        args: ["run", LAUNCH_SCRIPT],
        env,
      };
    }
    return { command: LAUNCH_SCRIPT, args: [], env };
  }

  private resolvePgid(): number | null {
    if (!this.proc) return null;
    const pgid = readProcessGroup(this.proc.pid);
    return isOwnProcessGroup(pgid, readProcessGroup(process.pid))
      ? pgid
      : null;
  }

  private logLauncherExit(proc: Bun.Subprocess): Promise<string> {
    const stderr = proc.stderr as ReadableStream<Uint8Array>;
    const decoder = new TextDecoder();
    let captured = "";

    const stderrDone = (async () => {
      const reader = stderr.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (captured.length < 8_192) {
          captured += decoder.decode(value, { stream: true });
        }
      }
      return captured;
    })().catch(() => captured);

    proc.exited.then(async (code) => {
      if (code === 0) return;
      const detail = (await Promise.race([
        stderrDone,
        sleep(200).then(() => captured),
      ])).trim();
      log.warn(
        `launch script exited with code ${code}${detail ? `: ${detail}` : ""}`,
      );
      if (this.proc === proc && !(await this.chromiumListening())) {
        this.proc = null;
        this.pgid = null;
        this.lastLaunchAt = null;
        this.startedAt = null;
        await this.stopOwnedXvfb();
        this.setState("stopped");
      }
    }).catch(() => {});

    return stderrDone;
  }

  private async listMatchingPids(): Promise<number[]> {
    const pids: number[] = [];
    const myPid = process.pid;
    for (const dirEntry of await readdir("/proc")) {
      if (!/^\d+$/.test(dirEntry)) continue;
      const pid = Number(dirEntry);
      if (pid === myPid || pid === 1) continue;
      try {
        const stat = await readFile(`/proc/${pid}/stat`, "utf8");
        const state = stat[stat.lastIndexOf(")") + 2];
        if (state === "Z") continue;
        const name = await readFile(`/proc/${pid}/comm`, "utf8");
        let cmdline = "";
        try {
          cmdline = await readFile(`/proc/${pid}/cmdline`, "utf8");
        } catch {
          // unreadable — skip
        }
        if (!isQuarkOrWineProcess(name, cmdline, this.extraPatterns)) {
          continue;
        }
        pids.push(pid);
      } catch {
        // process may have exited between readdir and read
      }
    }
    return pids;
  }

  private async quarkProcessesAlive(): Promise<boolean> {
    return (await this.listMatchingPids()).length > 0;
  }

  private async killByName(sig: "SIGTERM" | "SIGKILL"): Promise<void> {
    for (const pid of await this.listMatchingPids()) {
      try {
        process.kill(pid, sig);
      } catch {
        // already gone
      }
    }
  }

  private async wineserverK(): Promise<void> {
    const prefix = process.env["WINEPREFIX"] || WINEPREFIX;
    if (!existsSync(WINESERVER_BIN)) return;
    if ((process.getuid?.() ?? -1) === 0) {
      await run([
        "su",
        "-s",
        "/bin/bash",
        WINE_USER,
        "-c",
        `WINEPREFIX=${shellQuote(prefix)} ${shellQuote(WINESERVER_BIN)} -k`,
      ]).catch(
        () => {},
      );
    } else {
      await run([WINESERVER_BIN, "-k"], {
        ...process.env,
        WINEPREFIX: prefix,
      }).catch(() => {});
    }
  }

  private async ensureXvfbRunning(): Promise<void> {
    if (!XVFB_ONDEMAND || QUARK_DISPLAY === "xorg") return;
    if (this.xvfbProc && this.xvfbProc.exitCode === null) return;
    try {
      if (statSync(DISPLAY_SOCKET).isSocket()) return;
    } catch {
      // socket absent — spawn Xvfb lazily
    }
    if (!Bun.which("Xvfb")) return;

    rmSync("/tmp/.X0-lock", { force: true });
    rmSync(DISPLAY_SOCKET, { force: true });
    mkdirSync("/tmp/.X11-unix", { recursive: true });
    log.info(`starting on-demand Xvfb (${VNC_DISPLAY}, ${XVFB_SCREEN})`);
    this.xvfbProc = Bun.spawn(
      [
        "Xvfb",
        VNC_DISPLAY,
        "-screen",
        "0",
        XVFB_SCREEN,
        "-ac",
        "-nolisten",
        "tcp",
        "-extension",
        "GLX",
        "-dpi",
        "96",
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      if (this.xvfbProc.exitCode !== null) break;
      try {
        if (statSync(DISPLAY_SOCKET).isSocket()) return;
      } catch {
        // waiting for X socket
      }
      await sleep(100);
    }
  }

  private async stopOwnedXvfb(): Promise<void> {
    const proc = this.xvfbProc;
    this.xvfbProc = null;
    if (!proc) return;
    if (proc.exitCode === null) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // already gone
      }
      const exited = await Promise.race([
        proc.exited.then(() => true),
        sleep(1_500).then(() => false),
      ]);
      if (!exited && proc.exitCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        await proc.exited.catch(() => {});
      }
    }
    rmSync("/tmp/.X0-lock", { force: true });
    rmSync(DISPLAY_SOCKET, { force: true });
  }
}

// ── tiny process helpers ─────────────────────────────────────────────────────

/**
 * Process group of `pid` from /proc/<pid>/stat, or null when it cannot be read.
 * The pgrp is field 5, but `comm` is only parenthesised — it may itself contain
 * spaces and parentheses — so anchor the parse on the last ")".
 */
export function readProcessGroup(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const pgid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
    return Number.isInteger(pgid) && pgid > 0 ? pgid : null;
  } catch {
    return null;
  }
}

/**
 * True when `pgid` is a group the launcher created for itself and is therefore
 * safe to signal with `kill(-pgid)`.
 *
 * Everything the container entrypoint starts — the X server, x11vnc, the CDP
 * proxy, this manager — shares PID 1's group, and a spawned launcher inherits
 * it. Signalling that group means `kill(0)` / `kill(-1)`: it reaches every
 * process in the container, so Xvfb and x11vnc die with it and Quark can never
 * start again until the pod is recreated.
 */
export function isOwnProcessGroup(
  pgid: number | null,
  ownPgid: number | null,
): pgid is number {
  if (pgid === null || !Number.isInteger(pgid) || pgid <= 1) return false;
  return ownPgid === null || pgid !== ownPgid;
}

async function run(
  cmd: string[],
  env?: Record<string, string | undefined>,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const p = Bun.spawn(cmd, {
      stdout: "pipe",
      stderr: "pipe",
      ...(env ? { env } : {}),
    });
    const [code, stdout, stderr] = await Promise.all([
      p.exited,
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ]);
    return {
      ok: code === 0,
      stdout: stdout.trim(),
      stderr: stderr.trim(),
    };
  } catch (e) {
    return {
      ok: false,
      stdout: "",
      stderr: e instanceof Error ? e.message : String(e),
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Quote one value for the POSIX shell used by `su -c`. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
