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

function arMember(name: string, data: Buffer): Buffer {
  const header = Buffer.alloc(60, 0x20);
  header.write(`${name}/`, 0, "latin1");
  header.write("0", 16, "latin1");
  header.write("0", 28, "latin1");
  header.write("0", 34, "latin1");
  header.write("100644", 40, "latin1");
  header.write(String(data.length), 48, "latin1");
  header.write("`\n", 58, "latin1");
  const padding = data.length % 2 === 0 ? Buffer.alloc(0) : Buffer.from("\n");
  return Buffer.concat([header, data, padding]);
}

function buildAr(
  ...members: Array<{ name: string; data: Buffer | string }>
): Buffer {
  return Buffer.concat([
    Buffer.from("!<arch>\n", "latin1"),
    ...members.map(({ name, data }) =>
      arMember(
        name,
        typeof data === "string" ? Buffer.from(data, "latin1") : data,
      )
    ),
  ]);
}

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

test("debIsValid requires a debian-binary ar member", () => {
  const dir = mkdtempSync(join(tmpdir(), "quark-deb-valid-"));
  try {
    const valid = join(dir, "valid.deb");
    const invalid = join(dir, "invalid.deb");
    const noBinary = join(dir, "no-binary.deb");
    const truncated = join(dir, "truncated.deb");

    const validBytes = buildAr(
      { name: "control.tar.gz", data: "odd" },
      { name: "debian-binary", data: "2.0\n" },
    );
    writeFileSync(valid, validBytes);
    writeFileSync(invalid, "not an ar archive");
    writeFileSync(
      noBinary,
      buildAr({ name: "data.tar.xz", data: Buffer.alloc(16) }),
    );
    writeFileSync(truncated, validBytes.subarray(0, 40));

    expect(debIsValid(valid)).toBe(true);
    expect(debIsValid(invalid)).toBe(false);
    expect(debIsValid(noBinary)).toBe(false);
    expect(debIsValid(truncated)).toBe(false);
    expect(debIsValid(join(dir, "missing.deb"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
