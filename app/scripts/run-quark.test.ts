import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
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

test("buildQuarkExtraArgs keeps the memory and renderer limits", () => {
  const args = buildQuarkExtraArgs("--disable-gpu", "2");
  expect(args).toContain("--renderer-process-limit=2");
  expect(args).toContain("--disk-cache-size=16777216");
  expect(args).toContain("--media-cache-size=1");
  expect(args).toContain("SpareRendererForSitePerProcess");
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
