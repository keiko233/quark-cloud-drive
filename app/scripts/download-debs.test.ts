import { expect, test } from "bun:test";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cacheIsComplete,
  debIsValid,
  parseContentLength,
} from "./download-debs.ts";

test("parseContentLength accepts only positive integers", () => {
  expect(parseContentLength("123")).toBe(123);
  expect(parseContentLength(" 42 ")).toBe(42);
  expect(parseContentLength(null)).toBeUndefined();
  expect(parseContentLength("")).toBeUndefined();
  expect(parseContentLength("0")).toBeUndefined();
  expect(parseContentLength("-1")).toBeUndefined();
  expect(parseContentLength("1.5")).toBeUndefined();
  expect(parseContentLength("nope")).toBeUndefined();
});

test("cacheIsComplete checks the exact size and rejects empty files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quark-deb-cache-"));
  try {
    const file = join(dir, "package.deb");
    writeFileSync(file, "abc");
    expect(await cacheIsComplete(file, 3)).toBe(true);
    expect(await cacheIsComplete(file, 4)).toBe(false);
    expect(await cacheIsComplete(join(dir, "missing.deb"), 3)).toBe(false);

    const empty = join(dir, "empty.deb");
    writeFileSync(empty, "");
    expect(await cacheIsComplete(empty, 0)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("debIsValid requires a debian-binary ar member", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quark-deb-valid-"));
  try {
    const member = join(dir, "debian-binary");
    const valid = join(dir, "valid.deb");
    const invalid = join(dir, "invalid.deb");
    writeFileSync(member, "2.0\n");
    writeFileSync(invalid, "not an ar archive");

    const created = Bun.spawnSync(["ar", "rc", valid, "debian-binary"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(created.exitCode).toBe(0);
    expect(await debIsValid(valid)).toBe(true);
    expect(await debIsValid(invalid)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
