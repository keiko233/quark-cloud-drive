#!/usr/bin/env bun
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  commandExists,
  runCommand,
  type RunCommandOptions,
  splitArgs,
} from "./lib/process.ts";

const SERVER_DIR = resolve(import.meta.dir, "..");
const ROOT_DIR = resolve(SERVER_DIR, "..");
const IMAGE = process.env.IMAGE || "quark-docker:install-debug";
const CONTAINER = process.env.CONTAINER || "quark-install-debug";
const VNC_PORT = process.env.VNC_PORT || "5900";
const OUT_DIR = process.env.OUT_DIR || join(SERVER_DIR, ".prepared");
const OUT_FILE = process.env.OUT_FILE || join(SERVER_DIR, "wineprefix.tar.zst");
const TIMEOUT_SECONDS = Number(process.env.TIMEOUT_SECONDS || "1800");

/**
 * Prefer a usable local Podman, then Docker. `sudo -n` is only probed so a
 * rootful setup never stalls on an interactive sudo prompt. Set
 * CONTAINER_ENGINE to override, for example `CONTAINER_ENGINE="sudo podman"`.
 */
export async function resolveContainerEngine(
  configured = process.env.CONTAINER_ENGINE,
  hasCommand: (name: string) => boolean = commandExists,
  canRun: (command: string[]) => Promise<boolean> = async (command) =>
    (await runCommand([...command, "info"], { quiet: true, noThrow: true })).code === 0,
): Promise<string[]> {
  if (configured?.trim()) return splitArgs(configured);

  const candidates: string[][] = [];
  if (hasCommand("podman")) {
    candidates.push(["podman"]);
    if (hasCommand("sudo")) candidates.push(["sudo", "-n", "podman"]);
  }
  if (hasCommand("docker")) {
    candidates.push(["docker"]);
    if (hasCommand("sudo")) candidates.push(["sudo", "-n", "docker"]);
  }

  for (const candidate of candidates) {
    if (await canRun(candidate)) return candidate;
  }
  return ["sudo", "docker"];
}

function container(
  engine: string[],
  args: string[],
  options?: RunCommandOptions,
) {
  return runCommand([...engine, ...args], options);
}

const INIT_SCRIPT = String.raw`
set -e
WINEDLLOVERRIDES="mscoree,mshtml=" XDG_RUNTIME_DIR=/tmp wineboot --init &
for i in $(seq 1 60); do
    [ -f "$WINEPREFIX/system.reg" ] && echo "Wine prefix ready after $i seconds" && break
    sleep 1
done
[ -f "$WINEPREFIX/system.reg" ]
mkdir -p "$WINEPREFIX/drive_c/windows/Fonts"
find /usr/share/fonts \( -name "wqy-microhei.ttc" -o -name "wqy-zenhei.ttc" \) \
    -exec cp {} "$WINEPREFIX/drive_c/windows/Fonts/" \;
XDG_RUNTIME_DIR=/tmp wine regedit /S /tmp/cjk-fonts.reg
nohup env XDG_RUNTIME_DIR=/tmp wine /tmp/installer.exe --restart=deelevated \
    >/tmp/quark-installer.log 2>&1 &
( while true; do
    WID=$(DISPLAY=:0 xdotool search --onlyvisible --name "." 2>/dev/null | while read -r w; do
        name=$(DISPLAY=:0 xdotool getwindowname "$w" 2>/dev/null)
        case "$name" in *Firefox*|"") ;; *) echo "$w"; break ;; esac
    done | head -1)
    if [ -n "$WID" ]; then
        WNAME=$(DISPLAY=:0 xdotool getwindowname "$WID" 2>/dev/null)
        echo "Clicking: $WID ($WNAME)"
        DISPLAY=:0 xdotool windowactivate --sync "$WID" 2>/dev/null || true
        sleep 1
        eval "$(DISPLAY=:0 xdotool getwindowgeometry --shell "$WID" 2>/dev/null)"
        echo "Window geometry: $WIDTH"x"$HEIGHT"+"$X"+"$Y"
        TARGET_X=$((X + 445))
        TARGET_Y=$((Y + 126))
        DISPLAY=:0 xdotool mousemove "$TARGET_X" "$TARGET_Y" click 1 key Return
        echo "Clicked installer action at $TARGET_X,$TARGET_Y"
        sleep 8
    fi
    sleep 2
done ) >/tmp/quark-clicker.log 2>&1 &
echo "$!" >/tmp/quark-clicker.pid
`;

const FIND_SCRIPT = String.raw`
find "$WINEPREFIX/drive_c" \( -iname "quark_cloud_drive.exe" -o -iname "QuarkCloudDrive.exe" \) 2>/dev/null | grep -v proxy | head -1
`;

async function printContainerLog(
  engine: string[],
  containerName: string,
  path: string,
): Promise<void> {
  const result = await container(
    engine,
    ["exec", "-u", "wineuser", containerName, "tail", "-n", "120", path],
    { capture: true, noThrow: true },
  );
  const output = `${result.stdout}${result.stderr}`.trim();
  if (output) console.error(output);
}

async function main(): Promise<void> {
  process.chdir(ROOT_DIR);
  mkdirSync(OUT_DIR, { recursive: true });
  const engine = await resolveContainerEngine();

  console.log("Ensuring Spark deb dependencies are available...");
  await runCommand([process.execPath, "run", join(SERVER_DIR, "scripts/download-debs.ts")]);

  console.log(
    `Building installer/VNC image with ${engine.join(" ")}: ${IMAGE}`,
  );
  await container(engine, [
    "build",
    "-f",
    join(SERVER_DIR, "Dockerfile"),
    "--target",
    "install-debug",
    "-t",
    IMAGE,
    ".",
  ]);

  console.log(`Starting installer container: ${CONTAINER}`);
  await container(engine, ["rm", "-f", CONTAINER], { quiet: true, noThrow: true });
  await container(
    engine,
    [
      "run",
      "-d",
      "--name",
      CONTAINER,
      "--hostname",
      CONTAINER,
      "--platform",
      "linux/amd64",
      "-p",
      `${VNC_PORT}:5900`,
      "--security-opt",
      "seccomp=unconfined",
      "--shm-size=2gb",
      "-v",
      `${OUT_DIR}:/out`,
      IMAGE,
    ],
    { quiet: true },
  );

  console.log(`VNC is available at <host-ip>:${VNC_PORT} without authentication.`);
  console.log("Initializing Wine prefix and launching the Quark installer...");
  await container(engine, [
    "exec",
    "-u",
    "wineuser",
    CONTAINER,
    "bash",
    "-lc",
    INIT_SCRIPT,
  ]);

  console.log("Waiting for Quark executable to appear in the prefix.");
  console.log(
    "The clicker is running automatically; use VNC if the installer needs manual input.",
  );

  const deadline = Date.now() + TIMEOUT_SECONDS * 1_000;
  let exe = "";
  while (Date.now() < deadline) {
    const result = await container(
      engine,
      ["exec", "-u", "wineuser", CONTAINER, "bash", "-lc", FIND_SCRIPT],
      { capture: true, noThrow: true },
    );
    exe = result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ??
      "";
    if (exe) {
      console.log(`Found Quark executable: ${exe}`);
      break;
    }
    await Bun.sleep(5_000);
  }

  if (!exe) {
    console.error(
      `ERROR: Quark executable was not found after ${TIMEOUT_SECONDS}s.`,
    );
    console.error("Clicker log:");
    await printContainerLog(engine, CONTAINER, "/tmp/quark-clicker.log");
    console.error("Installer log:");
    await printContainerLog(engine, CONTAINER, "/tmp/quark-installer.log");
    process.exit(1);
  }

  console.log("Stopping Wine processes and archiving prefix...");
  await container(
    engine,
    [
      "exec",
      "-u",
      "wineuser",
      CONTAINER,
      "bash",
      "-lc",
      'kill "$(cat /tmp/quark-clicker.pid 2>/dev/null)" 2>/dev/null || true',
    ],
    { quiet: true, noThrow: true },
  );
  await container(
    engine,
    [
      "exec",
      "-u",
      "wineuser",
      CONTAINER,
      "bash",
      "-lc",
      "wineserver -k || true; sleep 2",
    ],
    { quiet: true, noThrow: true },
  );
  await container(engine, [
    "exec",
    CONTAINER,
    "bash",
    "-lc",
    'rm -f /out/wineprefix.tar.zst && tar --zstd -cf /out/wineprefix.tar.zst -C "$WINEPREFIX" .',
  ]);

  copyFileSync(join(OUT_DIR, "wineprefix.tar.zst"), OUT_FILE);
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  const owner = statSync(OUT_FILE);
  if (owner.uid !== uid || owner.gid !== gid) {
    await runCommand(["sudo", "chown", `${uid}:${gid}`, OUT_FILE]);
  }

  console.log(`Created ${OUT_FILE}`);
  console.log(
    `You can now run: ${engine.join(" ")} build -t quark-docker:latest .`,
  );
}

if (import.meta.main) {
  await main();
}
