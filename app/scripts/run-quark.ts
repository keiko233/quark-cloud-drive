#!/usr/bin/env bun
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, posix, resolve } from "node:path";
import {
  commandExists,
  execReplace,
  holdOpen,
  isRoot,
  runCommand,
  shellQuote,
  spawnBackground,
} from "./lib/process.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const DISPLAY_SOCKET = "/tmp/.X11-unix/X0";
const XORG_CONFIG = "/tmp/xorg-quark.conf";
const RUNTIME_DIR = "/tmp/runtime-wineuser";

const WINE_EXTRA_DRIVE_LETTERS = [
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

const MOUNT_ALIAS_PATTERN = /^[A-Za-z0-9._-]+$/;
const WIN32_RESERVED_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export interface WineDownloadMount {
  readonly alias: string;
  readonly unixRoot: string;
  readonly driveLetter: string;
  readonly wineRoot: string;
}

/**
 * Parse `QUARK_DOWNLOAD_DIRS` into deterministic Wine drive-letter bindings
 * (`m:`..`y:`, `d:`..`l:`). Mirrors `@quark/config`'s `parseDownloadMountSpecs`
 * without importing workspace packages so `run-quark.ts` stays standalone.
 */
export function planWineDownloadMounts(raw: string): WineDownloadMount[] {
  const trimmed = raw.trim();
  if (trimmed === "") return [];

  const entries = trimmed
    .split(/[,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);

  const mounts: WineDownloadMount[] = [];
  const seenAliases = new Set<string>(["downloads"]);
  const seenRoots = new Set<string>();

  for (const entry of entries) {
    const eq = entry.indexOf("=");
    const rawAlias = eq === -1 ? "" : entry.slice(0, eq).trim();
    const rawPath = eq === -1 ? entry : entry.slice(eq + 1).trim();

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
      throw new Error(`QUARK_DOWNLOAD_DIRS maps "${unixRoot}" more than once`);
    }
    if (mounts.length >= WINE_EXTRA_DRIVE_LETTERS.length) {
      throw new Error(
        `QUARK_DOWNLOAD_DIRS exceeds maximum of ${WINE_EXTRA_DRIVE_LETTERS.length} extra mounts`,
      );
    }

    const driveLetter = WINE_EXTRA_DRIVE_LETTERS[mounts.length]!;
    seenAliases.add(aliasKey);
    seenRoots.add(unixRoot);
    mounts.push({
      alias,
      unixRoot,
      driveLetter,
      wineRoot: `${driveLetter.toUpperCase()}:\\`,
    });
  }

  return mounts;
}

/**
 * Create `<wineprefix>/dosdevices/<letter>:` symlinks for each extra download
 * mount so Wine `fstatfs` queries the target volume directly instead of
 * container `overlayfs`.
 */
export function wireWineDownloadMounts(
  wineprefix: string,
  mounts: readonly WineDownloadMount[],
): void {
  if (mounts.length === 0) return;
  const dosdevicesDir = join(wineprefix, "dosdevices");
  mkdirSync(dosdevicesDir, { recursive: true });
  for (const mount of mounts) {
    mkdirSync(mount.unixRoot, { recursive: true });
    const linkPath = join(dosdevicesDir, `${mount.driveLetter}:`);
    rmSync(linkPath, { force: true });
    symlinkSync(mount.unixRoot, linkPath);
  }
}

export function deriveGpuBusId(pciAddress: string): string | null {
  const match = /^(?:[0-9a-fA-F]{4}:)?([0-9a-fA-F]{2}):([0-9a-fA-F]{2})\.([0-7])$/
    .exec(pciAddress.trim());
  if (!match) return null;
  return `PCI:${Number.parseInt(match[1], 16)}:${
    Number.parseInt(match[2], 16)
  }:${match[3]}`;
}

export function buildXorgConfig(busId: string): string {
  return `Section "ServerFlags"
    Option "AutoAddDevices"  "false"
    Option "AutoEnableDevices" "false"
    Option "AllowEmptyInput" "true"
    Option "DontVTSwitch"    "true"
    Option "AutoAddGPU"      "false"
    Option "AutoBindGPU"     "false"
EndSection

Section "Device"
    Identifier "GPU"
    Driver     "modesetting"
    BusID      "${busId}"
    Option     "DRI" "3"
EndSection

Section "Monitor"
    Identifier "Monitor0"
    HorizSync   28-80
    VertRefresh 48-75
EndSection

Section "Screen"
    Identifier "Screen0"
    Device     "GPU"
    Monitor    "Monitor0"
    DefaultDepth 24
    SubSection "Display"
        Depth  24
        Modes  "1280x720"
    EndSubSection
EndSection
`;
}

export function buildGpuFlags(useHwXorg: boolean, hasDri: boolean): string {
  if (useHwXorg && hasDri) {
    return `--ignore-gpu-blocklist
    --use-angle=d3d11`;
  }
  return `--disable-gpu
    --disable-gpu-compositing
    --disable-software-rasterizer
    --disable-accelerated-2d-canvas
    --disable-webgl
    --disable-3d-apis`;
}

export function hasAdequateDevShm(
  minBytes = 128 * 1024 * 1024,
  shmPath = "/dev/shm",
): boolean {
  try {
    const st = statfsSync(shmPath);
    const totalBytes = Number(st.bsize) * Number(st.blocks);
    return Number.isFinite(totalBytes) && totalBytes >= minBytes;
  } catch {
    return false;
  }
}

export function buildQuarkExtraArgs(
  gpuFlags: string,
  rendererLimit: string,
  useDevShm = true,
): string {
  const devShmFlag = useDevShm ? "" : "\n    --disable-dev-shm-usage";
  return `
    ${gpuFlags}${devShmFlag}
    --disable-background-networking
    --disable-component-update
    --disable-default-apps
    --disable-extensions
    --disable-component-extensions-with-background-pages
    --disable-sync
    --metrics-recording-only
    --no-first-run
    --no-pings
    --mute-audio
    --disable-smooth-scrolling
    --num-raster-threads=1
    --js-flags=--max-old-space-size=192
    --renderer-process-limit=${rendererLimit}
    --disk-cache-size=16777216
    --media-cache-size=1
    --disable-features=SpareRendererForSitePerProcess,Translate,MediaRouter,OptimizationHints,CalculateNativeWinOcclusion,AudioServiceOutOfProcess
`;
}

export function findQuarkExecutable(root: string): string | null {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      const lower = entry.name.toLowerCase();
      if (
        (lower === "quark_cloud_drive.exe" ||
          lower === "quarkclouddrive.exe") &&
        !fullPath.toLowerCase().includes("proxy")
      ) {
        return fullPath;
      }
    }
  }
  return null;
}

async function waitForSocket(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (statSync(DISPLAY_SOCKET).isSocket()) return true;
    } catch {
      // not created yet
    }
    await Bun.sleep(200);
  }
  return false;
}

function detectVaapiDriver(): string | undefined {
  if (process.env.LIBVA_DRIVER_NAME) return process.env.LIBVA_DRIVER_NAME;
  if (existsSync("/usr/lib/x86_64-linux-gnu/dri/iHD_drv_video.so")) {
    return "iHD";
  }
  if (existsSync("/usr/lib/x86_64-linux-gnu/dri/i965_drv_video.so")) {
    return "i965";
  }
  return undefined;
}

function findGpu(): { pci: string; vendor: string; busId: string } | null {
  let entries: string[];
  try {
    entries = readdirSync("/sys/class/drm");
  } catch {
    return null;
  }
  for (const entry of entries.filter((name) => /^card[0-9]+$/.test(name))) {
    const card = join("/sys/class/drm", entry);
    let vendor: string;
    try {
      vendor = readFileSync(join(card, "device/vendor"), "utf8").trim();
    } catch {
      continue;
    }
    if (vendor === "0x1234") continue; // QEMU/Bochs virtual VGA

    let pci: string;
    try {
      pci = basename(realpathSync(join(card, "device")));
    } catch {
      continue;
    }
    const busId = deriveGpuBusId(pci);
    if (busId) return { pci, vendor, busId };
  }
  return null;
}

async function main(): Promise<void> {
  process.env.MESA_GL_VERSION_OVERRIDE = "4.5";
  // Disable audio drivers in headless Wine; D3D overrides are appended below
  // when hardware Xorg/DRI is inactive.
  process.env.WINEDLLOVERRIDES = process.env.WINEDLLOVERRIDES ||
    "winemenubuilder.exe=d;mscoree,mshtml=;winepulse.drv,winealsa.drv=d";
  process.env.DISPLAY = process.env.DISPLAY || ":0";
  process.env.WINEPREFIX = process.env.WINEPREFIX || "/opt/spark-bottle";
  process.env.WINE_BIN = process.env.WINE_BIN ||
    "/opt/deepin-wine8-stable/bin/wine";
  process.env.WINESERVER_BIN = process.env.WINESERVER_BIN ||
    "/opt/deepin-wine8-stable/bin/wineserver";
  process.env.QUARK_RUNTIME = process.env.QUARK_RUNTIME || "spark";

  const quarkMode = (process.env.QUARK_MODE || "wine").trim().toLowerCase();
  console.log("=== quark-docker startup ===");
  console.log(`  QUARK_MODE    : ${quarkMode}`);
  console.log(`  QUARK_RUNTIME : ${process.env.QUARK_RUNTIME}`);
  console.log(`  WINEPREFIX    : ${process.env.WINEPREFIX}`);
  console.log(`  WINE_BIN      : ${process.env.WINE_BIN}`);
  console.log(`  DISPLAY       : ${process.env.DISPLAY}`);
  console.log(`  Running as UID: ${process.getuid?.() ?? "unknown"}`);

  if (quarkMode === "headless") {
    const headlessDownloads = process.env.QUARK_DOWNLOADS_DIR ||
      "/opt/spark-bottle/drive_c/users/wineuser/Downloads";
    mkdirSync(headlessDownloads, { recursive: true });
    process.env.QUARK_DOWNLOADS_DIR = headlessDownloads;
    process.env.QUARK_AUTOSTART = "false";
    console.log(
      `--- Experimental pure-Bun headless mode: skipping Xvfb/Xorg/x11vnc/Wine (downloads: ${headlessDownloads}) ---`,
    );
    process.chdir(REPO_ROOT);
    process.env.NODE_ENV = process.env.NODE_ENV || "production";
    process.env.BUN_JSC_forceRAMSize = process.env.BUN_JSC_FORCE_RAM_SIZE ||
      "100663296";
    const bundledEntry = join(REPO_ROOT, "dist/main.js");
    const entrypoint = existsSync(bundledEntry)
      ? bundledEntry
      : join(REPO_ROOT, "app/src/main.ts");
    execReplace(process.execPath, ["--smol", "run", entrypoint]);
  }

  rmSync("/tmp/.X0-lock", { force: true });
  rmSync(DISPLAY_SOCKET, { force: true });
  mkdirSync("/tmp/.X11-unix", { recursive: true });
  mkdirSync(RUNTIME_DIR, { recursive: true });
  chmodSync("/tmp/.X11-unix", 0o1777);
  chmodSync(RUNTIME_DIR, 0o700);
  writeFileSync(
    join(RUNTIME_DIR, "asoundrc"),
    `pcm.!default {
    type null
}
`,
  );
  if (isRoot()) {
    await runCommand(["chown", "wineuser:wineuser", RUNTIME_DIR]);
    await runCommand(["chown", "wineuser:wineuser", join(RUNTIME_DIR, "asoundrc")]);
  }

  // Auto-detect VAAPI driver for Intel GPU hardware video acceleration.
  console.log("--- DRI devices ---");
  try {
    console.log(`  ${readdirSync("/dev/dri").join(" ")}`);
  } catch {
    console.log("  (none)");
  }
  if (isRoot() && existsSync("/dev/dri")) {
    for (const entry of readdirSync("/dev/dri")) {
      if (/^(card[0-9]+|renderD[0-9]+)$/.test(entry)) {
        try {
          chmodSync(join("/dev/dri", entry), 0o666);
        } catch {
          // best effort, same as chmod ... 2>/dev/null || true
        }
      }
    }
  }

  const vaapiDriver = detectVaapiDriver();
  if (vaapiDriver) {
    process.env.LIBVA_DRIVER_NAME = vaapiDriver;
    console.log(`VAAPI driver  : ${vaapiDriver}`);
  } else {
    delete process.env.LIBVA_DRIVER_NAME;
    console.log("VAAPI driver  : (not detected)");
  }

  const gpu = findGpu();
  if (gpu) {
    console.log(
      `  Selected GPU  : ${gpu.pci} (vendor ${gpu.vendor}) -> BusID ${gpu.busId}`,
    );
  }

  let useHwXorg = false;
  if (
    (process.env.QUARK_DISPLAY || "xvfb") === "xorg" &&
    gpu &&
    commandExists("Xorg")
  ) {
    writeFileSync(XORG_CONFIG, buildXorgConfig(gpu.busId));
    console.log(
      `--- Starting Xorg (modesetting/DRI3, pinned to ${gpu.busId}) ---`,
    );
    const xorg = spawnBackground([
      "Xorg",
      ":0",
      "-noreset",
      "-nolisten",
      "tcp",
      "-config",
      XORG_CONFIG,
      "-logfile",
      "/tmp/Xorg.0.log",
    ]);
    if (await waitForSocket(8_000)) {
      console.log("Xorg started with hardware DRI3.");
      useHwXorg = true;
      delete process.env.MESA_GL_VERSION_OVERRIDE;
      process.env.MESA_LOADER_DRIVER_OVERRIDE =
        process.env.MESA_LOADER_DRIVER_OVERRIDE ?? "iris";
      console.log(
        `  MESA_LOADER_DRIVER_OVERRIDE: ${process.env.MESA_LOADER_DRIVER_OVERRIDE}`,
      );
    } else {
      console.log(
        "Xorg failed to start (see /tmp/Xorg.0.log); falling back to Xvfb.",
      );
      xorg.kill();
    }
  }

  if (!useHwXorg) {
    delete process.env.MESA_GL_VERSION_OVERRIDE;
    delete process.env.MESA_LOADER_DRIVER_OVERRIDE;
    if (!process.env.WINEDLLOVERRIDES.includes("d3d11=")) {
      process.env.WINEDLLOVERRIDES += ";d3d9,d3d10,d3d11,dxgi=d";
    }
    if ((process.env.XVFB_ONDEMAND || "true") === "false") {
      console.log(
        "--- Starting persistent Xvfb (XVFB_ONDEMAND=false, GLX disabled) ---",
      );
      spawnBackground([
        "Xvfb",
        ":0",
        "-screen",
        "0",
        process.env.XVFB_SCREEN || "800x600x16",
        "-ac",
        "-nolisten",
        "tcp",
        "-extension",
        "GLX",
        "-dpi",
        "96",
      ]);
      await waitForSocket(4_000);
    } else {
      console.log(
        "--- Display mode: on-demand Xvfb managed by ProcessManager ---",
      );
    }
  }

  if ((process.env.VNC_ONDEMAND || "true") === "false") {
    console.log(
      "--- Starting persistent x11vnc on :5900 (VNC_ONDEMAND=false) ---",
    );
    spawnBackground([
      "x11vnc",
      "-display",
      ":0",
      "-forever",
      "-shared",
      "-nopw",
      "-localhost",
      "-rfbport",
      "5900",
      "-cursor",
      "most",
      "-noxdamage",
      "-quiet",
    ]);
  } else {
    console.log("--- VNC mode: on-demand x11vnc via /vnc/ws ---");
  }

  console.log("--- Resolving Quark runtime ---");
  const sparkExe =
    "/opt/spark-bottle/drive_c/Program Files (x86)/quark-cloud-drive/QuarkCloudDrive.exe";
  let exe: string;
  let dataDir: string;
  let downloadsDir: string;

  if (process.env.QUARK_RUNTIME === "spark" && existsSync(sparkExe)) {
    process.env.WINEPREFIX = "/opt/spark-bottle";
    exe = sparkExe;
    dataDir = join(
      process.env.WINEPREFIX,
      "drive_c/users/wineuser/Application Data/quark-cloud-drive",
    );
    downloadsDir = join(
      process.env.WINEPREFIX,
      "drive_c/users/wineuser/Downloads",
    );
    console.log("  Runtime       : spark bottle");
  } else {
    const preferred = join(
      process.env.WINEPREFIX,
      "drive_c/users/wineuser/AppData/Local/Programs/QuarkCloudDrive/quark_cloud_drive.exe",
    );
    exe = existsSync(preferred)
      ? preferred
      : findQuarkExecutable(join(process.env.WINEPREFIX, "drive_c")) ?? "";
    dataDir = join(
      process.env.WINEPREFIX,
      "drive_c/users/wineuser/AppData/Local/QuarkCloudDrive",
    );
    downloadsDir = join(
      process.env.WINEPREFIX,
      "drive_c/users/wineuser/Downloads",
    );
    console.log("  Runtime       : standard wineprefix");
  }

  if (!exe || !existsSync(exe)) {
    console.error("ERROR: Quark executable not found");
    await holdOpen();
  }
  console.log(`  EXE           : ${exe}`);
  console.log(`  DATA_DIR      : ${dataDir}`);
  console.log(`  DOWNLOADS_DIR : ${downloadsDir}`);

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });
  process.env.QUARK_DATA_DIR = dataDir;
  process.env.QUARK_DOWNLOADS_DIR = downloadsDir;

  const extraMounts = planWineDownloadMounts(
    process.env.QUARK_DOWNLOAD_DIRS || "",
  );
  wireWineDownloadMounts(process.env.WINEPREFIX, extraMounts);
  for (const mount of extraMounts) {
    console.log(
      `  EXTRA_MOUNT   : ${mount.alias} -> ${mount.unixRoot} (${mount.wineRoot})`,
    );
  }

  if (isRoot()) {
    let dataWritable = await runCommand(
      ["su", "-s", "/bin/bash", "wineuser", "-c", `test -w ${shellQuote(dataDir)}`],
      { quiet: true, noThrow: true },
    );
    if (dataWritable.code !== 0) {
      await runCommand(["chown", "-R", "wineuser:wineuser", dataDir]);
      await runCommand(["chmod", "-R", "u+rwX", dataDir]);
      dataWritable = await runCommand(
        ["su", "-s", "/bin/bash", "wineuser", "-c", `test -w ${shellQuote(dataDir)}`],
        { quiet: true, noThrow: true },
      );
    }
    if (dataWritable.code !== 0) {
      console.error(
        `ERROR: Quark data directory is not writable by wineuser: ${dataDir}`,
      );
      await runCommand(["ls", "-ld", dataDir], { noThrow: true });
      await holdOpen();
    }

    // Never recursively chown DOWNLOADS_DIR or extra mounts (can be tens of GB).
    for (
      const targetRoot of [
        downloadsDir,
        ...extraMounts.map((mount) => mount.unixRoot),
      ]
    ) {
      await runCommand(["chown", "wineuser:wineuser", targetRoot]);
      await runCommand(["chmod", "u+rwX", targetRoot]);
      const writable = await runCommand(
        ["su", "-s", "/bin/bash", "wineuser", "-c", `test -w ${shellQuote(targetRoot)}`],
        { quiet: true, noThrow: true },
      );
      if (writable.code !== 0) {
        console.error(
          `ERROR: Quark download directory is not writable by wineuser: ${targetRoot}`,
        );
        await runCommand(["ls", "-ld", targetRoot], { noThrow: true });
        await holdOpen();
      }
    }
  }

  console.log("--- Configuring Chromium / Electron memory flags ---");
  const hasDri = existsSync("/dev/dri/renderD128") ||
    existsSync("/dev/dri/card0");
  if (useHwXorg && hasDri) {
    console.log(
      "Hardware Xorg + DRI detected; enabling hardware acceleration for Chromium.",
    );
  } else if (!useHwXorg) {
    console.log("Xvfb is active; disabling Chromium GPU acceleration.");
  } else {
    console.log(
      "No usable hardware Xorg/DRI found; disabling Chromium GPU acceleration.",
    );
  }

  // Keep background timer/window throttling enabled so minimizing Quark
  // genuinely suspends renderer timers. Cap active renderers at 2.
  const useDevShm = hasAdequateDevShm();
  if (!useDevShm) {
    console.log(
      "/dev/shm is missing or smaller than 128 MiB; falling back to --disable-dev-shm-usage.",
    );
  }
  process.env.QUARK_EXTRA_ARGS = buildQuarkExtraArgs(
    buildGpuFlags(useHwXorg, hasDri),
    process.env.QUARK_RENDERER_LIMIT || "2",
    useDevShm,
  );

  console.log(
    `--- Launching server (API on :${process.env.SERVER_PORT || "3000"}) ---`,
  );
  if (!commandExists("bun")) {
    console.error("ERROR: bun is required for the server");
    await holdOpen();
  }

  process.env.EXE = exe;
  process.env.START_LNK = "";
  process.env.WINEDEBUG = process.env.WINEDEBUG || "-all";

  const wow64 = join(
    process.env.WINEPREFIX,
    "drive_c/windows/system32/wow64.dll",
  );
  if (!existsSync(wow64)) {
    console.log("--- Initializing wineprefix (wineboot --init) ---");
    const quote = shellQuote;
    const wineboot = [
      `WINEPREFIX=${quote(process.env.WINEPREFIX)}`,
      `DISPLAY=${quote(process.env.DISPLAY)}`,
      "XDG_RUNTIME_DIR=/tmp/runtime-wineuser",
      "WINEDEBUG=-all",
      `WINEDLLOVERRIDES=${quote(process.env.WINEDLLOVERRIDES)}`,
      `${quote(process.env.WINE_BIN)} wineboot --init`,
    ].join(" ") + " >/tmp/wineboot-init.log 2>&1";
    const result = await runCommand(
      ["su", "-s", "/bin/bash", "wineuser", "-c", wineboot],
      { timeoutMs: 120_000, noThrow: true },
    );
    if (result.code === 124) {
      console.log(
        "  WARNING: wineboot --init still running after 120s; continuing anyway.",
      );
    } else if (existsSync(wow64)) {
      console.log(
        "  wineprefix initialized (wineboot finished, wow64 builtins present).",
      );
    } else {
      console.log(
        "  WARNING: wineboot finished but wow64.dll missing; Quark may fail to launch.",
      );
      await runCommand(["tail", "-n", "5", "/tmp/wineboot-init.log"], { noThrow: true });
    }
    await runCommand(
      [
        "su",
        "-s",
        "/bin/bash",
        "wineuser",
        "-c",
        `WINEPREFIX=${quote(process.env.WINEPREFIX)} ${quote(process.env.WINESERVER_BIN)} -k`,
      ],
      { quiet: true, noThrow: true },
    );
    await Bun.sleep(1_000);
  }

  process.chdir(REPO_ROOT);
  if (process.env.QUARK_DEV === "1") {
    console.log("--- Development mode: Bun watch + stable Wine client ---");
    execReplace(process.execPath, [
      "run",
      join(import.meta.dir, "dev-entrypoint.ts"),
    ]);
  }

  process.env.NODE_ENV = process.env.NODE_ENV || "production";
  process.env.BUN_JSC_forceRAMSize = process.env.BUN_JSC_FORCE_RAM_SIZE ||
    "100663296";
  const bundledEntry = join(REPO_ROOT, "dist/main.js");
  const entrypoint = existsSync(bundledEntry)
    ? bundledEntry
    : join(REPO_ROOT, "app/src/main.ts");
  execReplace(process.execPath, [
    "--smol",
    "run",
    entrypoint,
  ]);
}

if (import.meta.main) {
  await main();
}
