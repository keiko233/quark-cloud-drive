#!/usr/bin/env bun
import {
  existsSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  execReplace,
  requireEnv,
  runCommand,
  splitArgs,
} from "./lib/process.ts";

export interface WineLaunchOptions {
  exe: string;
  runtime: string;
  startLnk: string;
  cdpPort: string;
  extraArgs: string[];
}

/**
 * Build the Wine argv used for both Spark and standard wineprefix runtimes.
 * The Spark runtime launches the executable directly from its install folder
 * and uses the same `--launch-from=desktopicon` flag as the desktop shortcut.
 */
export function buildWineArgs(options: WineLaunchOptions): string[] {
  const remoteDebugging = [
    `--remote-debugging-port=${options.cdpPort}`,
    "--remote-debugging-address=0.0.0.0",
    "--remote-allow-origins=*",
  ];

  if (options.runtime === "spark" || options.startLnk) {
    return [
      options.exe,
      "--launch-from=desktopicon",
      "--no-sandbox",
      ...remoteDebugging,
      ...options.extraArgs,
    ];
  }

  return [
    basename(options.exe),
    "--launch-from=startmenu",
    "--brand-clouddrive",
    ...remoteDebugging,
    ...options.extraArgs,
  ];
}

function removeSnapshots(dataDir: string): void {
  let entries: string[];
  try {
    entries = readdirSync(dataDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry === "Snapshots" || entry.startsWith("Snapshots.CHROME_DELETE")) {
      rmSync(join(dataDir, entry), { recursive: true, force: true });
    }
  }
}

async function main(): Promise<void> {
  const exe = requireEnv("EXE");
  const wineBin = process.env.WINE_BIN ||
    "/opt/deepin-wine8-stable/bin/wine";
  const wineserverBin = process.env.WINESERVER_BIN ||
    "/opt/deepin-wine8-stable/bin/wineserver";
  const startLnk = process.env.START_LNK ?? "";
  const runtime = process.env.QUARK_RUNTIME || "spark";
  const cdpPort = process.env.QUARK_CDP_PORT || "9222";

  // Make sure the global flags below are set on the wine process.
  process.env.DISPLAY = process.env.DISPLAY || ":0";
  process.env.LIBVA_DRIVER_NAME = process.env.LIBVA_DRIVER_NAME ?? "";
  process.env.WINEDEBUG = process.env.WINEDEBUG || "-all";
  process.env.WINEDLLOVERRIDES = process.env.WINEDLLOVERRIDES ||
    "winemenubuilder.exe=d;mscoree,mshtml=;winepulse.drv,winealsa.drv=d";
  process.env.XDG_RUNTIME_DIR = "/tmp/runtime-wineuser";
  process.env.ALSA_CONFIG_PATH = "/tmp/runtime-wineuser/asoundrc";

  // Mesa env-var lines reject empty strings, so unset when not configured.
  if (process.env.MESA_GL_VERSION_OVERRIDE) {
    // keep the inherited value
  } else {
    delete process.env.MESA_GL_VERSION_OVERRIDE;
  }
  if (process.env.MESA_LOADER_DRIVER_OVERRIDE) {
    // keep the inherited value
  } else {
    delete process.env.MESA_LOADER_DRIVER_OVERRIDE;
  }

  const quarkDataDir = requireEnv("QUARK_DATA_DIR");
  const settingsCandidates = [
    "/usr/local/bin/configure-quark-settings.ts",
    join(import.meta.dir, "configure-quark-settings.ts"),
  ];
  const settingsScript = settingsCandidates.find(existsSync);
  if (!settingsScript) {
    throw new Error("configure-quark-settings.ts was not found");
  }
  await runCommand([process.execPath, "run", settingsScript, quarkDataDir]);

  // Prune transient Chromium crash dumps, metrics histograms, and stale
  // snapshots before launching so Chromium does not mmap old `.pma` files.
  for (
    const path of [
      join(quarkDataDir, "Crashpad/reports"),
      join(quarkDataDir, "BrowserMetrics"),
    ]
  ) {
    rmSync(path, { recursive: true, force: true });
  }
  removeSnapshots(quarkDataDir);
  if (runtime !== "spark" && !startLnk) {
    removeSnapshots(
      join(
        process.env.WINEPREFIX || "/opt/spark-bottle",
        "drive_c/users/wineuser/AppData/Local/QuarkCloudDrive/User Data",
      ),
    );
  }

  await runCommand([wineserverBin, "-k"], { quiet: true, noThrow: true });
  process.chdir(dirname(exe));

  const args = buildWineArgs({
    exe,
    runtime,
    startLnk,
    cdpPort,
    extraArgs: splitArgs(process.env.QUARK_EXTRA_ARGS),
  });
  const niceBin = Bun.which("nice");
  if (niceBin) {
    execReplace(niceBin, ["-n", "10", wineBin, ...args]);
  }
  execReplace(wineBin, args);
}

if (import.meta.main) {
  await main();
}
