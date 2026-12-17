import { expect, test } from "bun:test";
import { buildWineArgs } from "./launch-quark.ts";

test("Spark launch uses the desktop-icon arguments and extra flags", () => {
  const exe =
    "/opt/spark-bottle/drive_c/Program Files (x86)/quark-cloud-drive/QuarkCloudDrive.exe";
  const args = buildWineArgs({
    exe,
    runtime: "spark",
    startLnk: "",
    cdpPort: "9222",
    extraArgs: ["--disable-gpu", "--no-first-run"],
  });

  expect(args[0]).toBe(exe);
  expect(args).toContain("--launch-from=desktopicon");
  expect(args).toContain("--no-sandbox");
  expect(args).toContain("--remote-debugging-port=9222");
  expect(args.slice(-2)).toEqual(["--disable-gpu", "--no-first-run"]);
});

test("standard wineprefix launch keeps the start-menu arguments", () => {
  const args = buildWineArgs({
    exe: "/wine/drive_c/QuarkCloudDrive.exe",
    runtime: "standard",
    startLnk: "",
    cdpPort: "9333",
    extraArgs: [],
  });

  expect(args[0]).toBe("QuarkCloudDrive.exe");
  expect(args).toContain("--launch-from=startmenu");
  expect(args).toContain("--brand-clouddrive");
  expect(args).toContain("--remote-debugging-port=9333");
  expect(args).not.toContain("--no-sandbox");
});

test("a START_LNK still selects the Spark launch path", () => {
  const args = buildWineArgs({
    exe: "QuarkCloudDrive.exe",
    runtime: "standard",
    startLnk: "1",
    cdpPort: "9222",
    extraArgs: [],
  });
  expect(args).toContain("--launch-from=desktopicon");
});
