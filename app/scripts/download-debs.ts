#!/usr/bin/env bun
import { $ } from "dax";
import {
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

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
    const response = await $.request(url)
      .method("HEAD")
      .timeout(30_000)
      .fetch();
    const length = parseContentLength(
      response.headers.get("content-length"),
    );
    await response.cancelBody();
    return length;
  } catch {
    return undefined;
  }
}

/** A .deb is an `ar` archive that always carries a `debian-binary` member. */
export async function debIsValid(filePath: string): Promise<boolean> {
  if (!$.commandExistsSync("ar")) return false;
  const result = await $`ar t ${filePath}`.quiet().noThrow();
  return result.code === 0 &&
    result.stdout.split(/\r?\n/).includes("debian-binary");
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
  return await debIsValid(filePath);
}

async function downloadWithAria(url: string, dest: string): Promise<void> {
  const part = `${dest}.part`;
  await $`aria2c -x ${CONNECTIONS} -s ${CONNECTIONS} -k 1M \
    --continue=true --max-tries=5 --retry-wait=2 \
    --connect-timeout=15 --timeout=120 \
    --file-allocation=none --auto-file-renaming=false --allow-overwrite=true \
    --console-log-level=warn --summary-interval=0 \
    -d ${dirname(dest)} -o ${basename(part)} ${url}`;
  renameSync(part, dest);
}

async function downloadWithCurl(url: string, dest: string): Promise<void> {
  const part = `${dest}.part`;
  await $`curl -fL --retry 5 --retry-delay 2 --retry-all-errors \
    --connect-timeout 15 --speed-limit 1024 --speed-time 60 \
    -C - ${url} -o ${part}`;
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

  if ($.commandExistsSync("aria2c")) {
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
  if (!(await debIsValid(dest))) {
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
