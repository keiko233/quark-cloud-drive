import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDownloadMountSpecs } from "@quark/config";
import {
  QuarkInputError,
  resolveDownloadTargetDir,
} from "./download-targets.ts";

const DEFAULT_WINE_DIR = "C:\\users\\wineuser\\Downloads";

test("omitted targetDir preserves default renderer Downloads directory", () => {
  expect(
    resolveDownloadTargetDir({
      defaultWineDir: DEFAULT_WINE_DIR,
      defaultUnixDir: "",
      extraMounts: [],
    }),
  ).toEqual({
    mountAlias: "downloads",
    winePath: DEFAULT_WINE_DIR,
    unixPath: null,
  });
});

test("relative subpaths resolve under default Downloads and create missing folders", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "quark-dl-target-"));
  try {
    const downloadsDir = join(sandbox, "downloads");
    mkdirSync(downloadsDir, { recursive: true });

    const resolved = resolveDownloadTargetDir({
      targetDir: "movies/2026/科幻",
      defaultWineDir: DEFAULT_WINE_DIR,
      defaultUnixDir: downloadsDir,
      extraMounts: [],
    });

    expect(resolved.mountAlias).toBe("downloads");
    expect(resolved.winePath).toBe("C:\\users\\wineuser\\Downloads\\movies\\2026\\科幻");
    expect(existsSync(join(downloadsDir, "movies/2026/科幻"))).toBe(true);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("allowlisted extra mounts map to dedicated Wine drive letters and accept exact Unix paths", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "quark-extra-target-"));
  try {
    const downloadsDir = join(sandbox, "downloads");
    const mediaDir = join(sandbox, "media");
    const archiveDir = join(sandbox, "archive");
    mkdirSync(downloadsDir, { recursive: true });
    mkdirSync(mediaDir, { recursive: true });
    mkdirSync(archiveDir, { recursive: true });

    const extraMounts = parseDownloadMountSpecs(
      `media=${mediaDir},archive=${archiveDir}`,
    );

    const byAlias = resolveDownloadTargetDir({
      targetDir: "media/anime/season-1",
      defaultWineDir: DEFAULT_WINE_DIR,
      defaultUnixDir: downloadsDir,
      extraMounts,
    });
    expect(byAlias.mountAlias).toBe("media");
    expect(byAlias.winePath).toBe("M:\\anime\\season-1");
    expect(existsSync(join(mediaDir, "anime/season-1"))).toBe(true);

    const byMountRoot = resolveDownloadTargetDir({
      targetDir: "archive",
      defaultWineDir: DEFAULT_WINE_DIR,
      defaultUnixDir: downloadsDir,
      extraMounts,
    });
    expect(byMountRoot.mountAlias).toBe("archive");
    expect(byMountRoot.winePath).toBe("N:\\");

    const byUnixPath = resolveDownloadTargetDir({
      targetDir: `${archiveDir}/backups/2026`,
      defaultWineDir: DEFAULT_WINE_DIR,
      defaultUnixDir: downloadsDir,
      extraMounts,
    });
    expect(byUnixPath.mountAlias).toBe("archive");
    expect(byUnixPath.winePath).toBe("N:\\backups\\2026");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("rejects traversal, raw drive letters, symlink escapes, and Win32 reserved names", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "quark-unsafe-target-"));
  try {
    const downloadsDir = join(sandbox, "downloads");
    const outsideDir = join(sandbox, "outside");
    mkdirSync(downloadsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(downloadsDir, "escape-link"));
    writeFileSync(join(downloadsDir, "regular-file"), "x");

    const run = (targetDir: string) =>
      resolveDownloadTargetDir({
        targetDir,
        defaultWineDir: DEFAULT_WINE_DIR,
        defaultUnixDir: downloadsDir,
        extraMounts: [],
      });

    expect(() => run("../outside")).toThrow(QuarkInputError);
    expect(() => run("movies/../../etc")).toThrow(QuarkInputError);
    expect(() => run("/etc/passwd")).toThrow(QuarkInputError);
    expect(() => run("Z:\\etc")).toThrow(QuarkInputError);
    expect(() => run("C:\\Windows\\System32")).toThrow(QuarkInputError);
    expect(() => run("\\\\server\\share")).toThrow(QuarkInputError);
    expect(() => run("escape-link/sub")).toThrow(/escapes allowlisted root/);
    expect(() => run("regular-file/sub")).toThrow(/not a directory/);
    expect(() => run("CON/test")).toThrow(/reserved Windows device name/);
    expect(() => run("movies/COM1.bak")).toThrow(/reserved Windows device name/);
    expect(() => run("movies/trailing-dot.")).toThrow(/end with a dot/);
    expect(() => run("movies/bad*name")).toThrow(/invalid Windows characters/);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
