#!/usr/bin/env bun
import {
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { commandExists, runCommand } from "./lib/process.ts";

const SERVER_DIR = resolve(import.meta.dir, "..");
const DEB_DIR = process.env.DEB_DIR || join(SERVER_DIR, ".deb-cache");
const DEEPIN_WINE8_URL = process.env.DEEPIN_WINE8_URL ||
  "https://d.spark-app.store/amd64-store/depends/deepin-wine8/deepin-wine8-stable_8.16deepin41_spark1_amd64.deb";
const SPARK_QUARK_URL = process.env.SPARK_QUARK_URL ||
  "https://d.spark-app.store/store/network/cn.quarkclouddrive.spark/cn.quarkclouddrive.spark_3.2.6spark4_all.deb";

// The Spark store throttles each connection hard (~45-180 KB/s from cloud CI),
// so a single stream can take 30+ minutes for the ~190 MiB of packages.
// Split the transfer across connections instead. Override with
// DEB_DOWNLOAD_CONNECTIONS.
const configuredConnections = Number(
  process.env.DEB_DOWNLOAD_CONNECTIONS || "16",
);
const CONNECTIONS = Number.isInteger(configuredConnections) &&
    configuredConnections > 0
  ? configuredConnections
  : 16;

export function parseContentLength(value: string | null): number | undefined {
  if (!value) return undefined;
  const length = Number(value.trim());
  return Number.isSafeInteger(length) && length > 0 ? length : undefined;
}

async function contentLength(url: string): Promise<number | undefined> {
  try {
    const response = await fetch(url, {
      method: "HEAD",
      signal: AbortSignal.timeout(30_000),
    });
    const length = parseContentLength(
      response.headers.get("content-length"),
    );
    await response.body?.cancel();
    return length;
  } catch {
    return undefined;
  }
}

const AR_MAGIC = "!<arch>\n";
const AR_HEADER_BYTES = 60;

/** A .deb is an `ar` archive that always carries a `debian-binary` member. */
export function debIsValid(filePath: string): boolean {
  let fd: number | undefined;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size < AR_MAGIC.length) return false;

    fd = openSync(filePath, "r");
    const magic = Buffer.alloc(AR_MAGIC.length);
    if (readSync(fd, magic, 0, magic.length, 0) !== magic.length) return false;
    if (magic.toString("latin1") !== AR_MAGIC) return false;

    let offset = AR_MAGIC.length;
    let fileNameTable: string | undefined;
    while (offset + AR_HEADER_BYTES <= stat.size) {
      const header = Buffer.alloc(AR_HEADER_BYTES);
      if (
        readSync(fd, header, 0, AR_HEADER_BYTES, offset) !== AR_HEADER_BYTES
      ) {
        return false;
      }
      if (header[58] !== 0x60 || header[59] !== 0x0a) return false;

      const sizeText = header.toString("latin1", 48, 58).trim();
      if (!/^\d+$/.test(sizeText)) return false;
      const memberSize = Number(sizeText);
      if (!Number.isSafeInteger(memberSize)) return false;

      const dataOffset = offset + AR_HEADER_BYTES;
      if (dataOffset + memberSize > stat.size) return false;

      const rawName = header.toString("latin1", 0, 16).trim();
      let memberName: string;
      if (rawName.startsWith("#1/")) {
        const nameLength = Number(rawName.slice(3));
        if (
          !Number.isInteger(nameLength) ||
          nameLength < 0 ||
          nameLength > memberSize
        ) {
          return false;
        }
        const name = Buffer.alloc(nameLength);
        if (readSync(fd, name, 0, nameLength, dataOffset) !== nameLength) {
          return false;
        }
        memberName = name.toString("latin1").replace(/\0+$/, "");
      } else if (rawName === "//") {
        const table = Buffer.alloc(memberSize);
        if (readSync(fd, table, 0, memberSize, dataOffset) !== memberSize) {
          return false;
        }
        fileNameTable = table.toString("latin1");
        memberName = rawName;
      } else if (rawName.startsWith("/") && /^\d+$/.test(rawName.slice(1))) {
        const nameOffset = Number(rawName.slice(1));
        if (
          fileNameTable === undefined || nameOffset >= fileNameTable.length
        ) {
          return false;
        }
        const end = fileNameTable.indexOf("/\n", nameOffset);
        memberName = fileNameTable.slice(
          nameOffset,
          end === -1 ? fileNameTable.length : end,
        );
      } else {
        memberName = rawName.endsWith("/") ? rawName.slice(0, -1) : rawName;
      }

      if (memberName === "debian-binary") return true;
      offset = dataOffset + memberSize + (memberSize % 2);
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export async function cacheIsComplete(
  filePath: string,
  expectedSize: number | undefined,
): Promise<boolean> {
  let size: number;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return false;
    size = stat.size;
  } catch {
    return false;
  }

  if (expectedSize !== undefined) return size === expectedSize;
  return debIsValid(filePath);
}

async function downloadWithAria(url: string, dest: string): Promise<void> {
  const part = `${dest}.part`;
  await runCommand([
    "aria2c",
    "-x",
    String(CONNECTIONS),
    "-s",
    String(CONNECTIONS),
    "-k",
    "1M",
    "--continue=true",
    "--max-tries=5",
    "--retry-wait=2",
    "--connect-timeout=15",
    "--timeout=120",
    "--file-allocation=none",
    "--auto-file-renaming=false",
    "--allow-overwrite=true",
    "--console-log-level=warn",
    "--summary-interval=0",
    "-d",
    dirname(dest),
    "-o",
    basename(part),
    url,
  ]);
  renameSync(part, dest);
}

async function downloadWithCurl(url: string, dest: string): Promise<void> {
  const part = `${dest}.part`;
  await runCommand([
    "curl",
    "-fL",
    "--retry",
    "5",
    "--retry-delay",
    "2",
    "--retry-all-errors",
    "--connect-timeout",
    "15",
    "--speed-limit",
    "1024",
    "--speed-time",
    "60",
    "-C",
    "-",
    url,
    "-o",
    part,
  ]);
  renameSync(part, dest);
}

export async function downloadDeb(url: string, dest: string): Promise<void> {
  const name = basename(dest);
  const expectedSize = await contentLength(url);

  // Reuse a cache entry only when it is provably complete; never trust a
  // truncated file just because the size probe failed.
  if (await cacheIsComplete(dest, expectedSize)) {
    console.log(`Using cached ${name}`);
    return;
  }

  console.log(
    `Downloading ${name}${expectedSize ? ` (${expectedSize} bytes)` : ""}`,
  );
  rmSync(dest, { force: true });

  if (commandExists("aria2c")) {
    await downloadWithAria(url, dest);
  } else {
    await downloadWithCurl(url, dest);
  }

  const size = statSync(dest).size;
  if (expectedSize !== undefined && size !== expectedSize) {
    throw new Error(
      `Size mismatch for ${name}: expected ${expectedSize}, got ${size}`,
    );
  }
  if (!debIsValid(dest)) {
    throw new Error(`Downloaded ${name} is not a valid .deb archive`);
  }
  console.log(`Saved ${name} (${size} bytes)`);
}

async function main(): Promise<void> {
  mkdirSync(DEB_DIR, { recursive: true });
  await downloadDeb(DEEPIN_WINE8_URL, join(DEB_DIR, "deepin-wine8.deb"));
  await downloadDeb(SPARK_QUARK_URL, join(DEB_DIR, "quark-spark.deb"));
  console.log(`Spark deb dependencies ready in ${DEB_DIR}`);
}

if (import.meta.main) {
  await main();
}
