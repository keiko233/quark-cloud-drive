import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGpuFlags,
  buildQuarkExtraArgs,
  buildXorgConfig,
  deriveGpuBusId,
  findQuarkExecutable,
  hasAdequateDevShm,
  planWineDownloadMounts,
  wireWineDownloadMounts,
} from "./run-quark.ts";

test("deriveGpuBusId parses PCI addresses with optional domains", () => {
  expect(deriveGpuBusId("0000:00:02.0")).toBe("PCI:0:2:0");
  expect(deriveGpuBusId("0000:0a:1f.3")).toBe("PCI:10:31:3");
  expect(deriveGpuBusId("00:02.0")).toBe("PCI:0:2:0");
  expect(deriveGpuBusId("not-a-pci-address")).toBeNull();
});

test("buildXorgConfig pins the selected GPU", () => {
  const config = buildXorgConfig("PCI:0:2:0");
  expect(config).toContain('Driver     "modesetting"');
  expect(config).toContain('BusID      "PCI:0:2:0"');
  expect(config).toContain('Modes  "1280x720"');
});

test("buildGpuFlags only enables hardware acceleration with Xorg + DRI", () => {
  const hardware = buildGpuFlags(true, true);
  expect(hardware).toContain("--ignore-gpu-blocklist");
  expect(hardware).toContain("--use-angle=d3d11");

  for (const flags of [buildGpuFlags(false, true), buildGpuFlags(true, false)]) {
    expect(flags).toContain("--disable-gpu");
    expect(flags).toContain("--disable-3d-apis");
  }
});

test("buildQuarkExtraArgs keeps memory/renderer limits and avoids size-opt/tmp fallback by default", () => {
  const args = buildQuarkExtraArgs("--disable-gpu", "2");
  expect(args).toContain("--renderer-process-limit=2");
  expect(args).toContain("--disk-cache-size=16777216");
  expect(args).toContain("--media-cache-size=1");
  expect(args).toContain("--num-raster-threads=1");
  expect(args).toContain("--disable-smooth-scrolling");
  expect(args).toContain("--js-flags=--max-old-space-size=192");
  expect(args).not.toContain("--optimize-for-size");
  expect(args).not.toContain("--disable-dev-shm-usage");
  expect(args).toContain("SpareRendererForSitePerProcess");

  const fallback = buildQuarkExtraArgs("--disable-gpu", "2", false);
  expect(fallback).toContain("--disable-dev-shm-usage");
});

test("hasAdequateDevShm handles missing paths and size thresholds", () => {
  expect(hasAdequateDevShm(1, "/nonexistent/shm-path")).toBe(false);
  expect(hasAdequateDevShm(Number.MAX_SAFE_INTEGER)).toBe(false);
});

test("findQuarkExecutable skips proxy wrappers", () => {
  const dir = mkdtempSync(join(tmpdir(), "quark-exe-"));
  try {
    const proxyDir = join(dir, "proxy");
    const appDir = join(dir, "app");
    mkdirSync(proxyDir, { recursive: true });
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(proxyDir, "QuarkCloudDrive.exe"), "");
    const expected = join(appDir, "QuarkCloudDrive.exe");
    writeFileSync(expected, "");

    expect(findQuarkExecutable(dir)).toBe(expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("planWineDownloadMounts assigns deterministic Wine drive letters and rejects unsafe specs", () => {
  const mounts = planWineDownloadMounts("media=/media, /mnt/archive/ ; tv=/srv/tv");
  expect(mounts).toEqual([
    { alias: "media", unixRoot: "/media", driveLetter: "m", wineRoot: "M:\\" },
    { alias: "archive", unixRoot: "/mnt/archive", driveLetter: "n", wineRoot: "N:\\" },
    { alias: "tv", unixRoot: "/srv/tv", driveLetter: "o", wineRoot: "O:\\" },
  ]);

  expect(() => planWineDownloadMounts("relative/path")).toThrow(/absolute Unix path/);
  expect(() => planWineDownloadMounts("root=/")).toThrow(/container root/);
  expect(() => planWineDownloadMounts("downloads=/media")).toThrow(/duplicate or reserved/);
  expect(() => planWineDownloadMounts("CON=/media")).toThrow(/invalid mount alias/);
});

test("wireWineDownloadMounts creates dosdevices drive-letter symlinks", () => {
  const dir = mkdtempSync(join(tmpdir(), "quark-mounts-"));
  try {
    const prefix = join(dir, "prefix");
    const mediaRoot = join(dir, "media");
    const mounts = planWineDownloadMounts(`media=${mediaRoot}`);
    wireWineDownloadMounts(prefix, mounts);

    expect(readlinkSync(join(prefix, "dosdevices", "m:"))).toBe(mediaRoot);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
