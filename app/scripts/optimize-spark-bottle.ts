/**
 * Build-time optimizer for `/opt/spark-bottle` and `/opt/deepin-wine8-stable`.
 *
 * Performs four deterministic, lossless size & runtime memory optimizations in
 * the same Docker layer where the `.deb` / `files.7z` archives are extracted:
 *   1. Normalizes `drive_c/users/@current_user@` -> `drive_c/users/wineuser`
 *      and removes dead installer/license artifacts (`LICENSES.chromium.html`,
 *      `unins000.*`, loose `.ilk`/`.pdb`/`.dylib`/`.map` files).
 *   2. Repacks `resources/app.asar` (Chromium 16-byte Pickle header), stripping
 *      MSVC incremental linker `.ilk`/`.pdb` files, macOS `.dylib` binaries,
 *      and source maps (~23.5 MiB), while patching `dist/main/main.js` to
 *      shrink the hardcoded 256 MiB disk cache and neutralize Quark's forked
 *      local server, hidden background share BrowserWindow, and 10s auto-updater
 *      (each gated by `QUARK_KEEP_*=1` env escape hatches).
 *   3. Hardlinks identical files >= 64 KiB across `/opt/spark-bottle` (such as
 *      the 71.4 MiB duplicated Flutter engine/FFmpeg DLLs and 5.7 MiB shell
 *      extension DLLs) so Docker's tar layer stores them once.
 *   4. Strips static `.a` archives and man/doc directories from
 *      `/opt/deepin-wine8-stable` when passed as the optional second path.
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, extname, join } from "node:path";

export interface AsarIntegrity {
  algorithm: "SHA256";
  hash: string;
  blockSize: number;
  blocks: string[];
}

export interface AsarFileNode {
  size: number;
  offset?: string;
  unpacked?: boolean;
  executable?: boolean;
  integrity?: AsarIntegrity;
}

export interface AsarDirectoryNode {
  files: Record<string, AsarNode>;
}

export type AsarNode = AsarFileNode | AsarDirectoryNode;

export interface OptimizeStats {
  removedFiles: number;
  removedBytes: number;
  hardlinkedFiles: number;
  hardlinkedBytes: number;
  asarBeforeBytes: number;
  asarAfterBytes: number;
  asarStrippedEntries: number;
  mainJsPatched: boolean;
}

const STRIP_EXTENSIONS = new Set([".ilk", ".pdb", ".dylib", ".map"]);
const LOOSE_REMOVAL_NAMES = new Set([
  "LICENSES.chromium.html",
  "unins000.exe",
  "unins000.dat",
  "unins000.msg",
]);
const HARDLINK_MIN_BYTES = 64 * 1024;

function isDirectoryNode(node: AsarNode): node is AsarDirectoryNode {
  return typeof (node as AsarDirectoryNode).files === "object" &&
    (node as AsarDirectoryNode).files !== null;
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

export function computeAsarIntegrity(
  content: Uint8Array,
  blockSize = 4 * 1024 * 1024,
): AsarIntegrity {
  const fullHash = createHash("sha256").update(content).digest("hex");
  const blocks: string[] = [];
  if (content.byteLength === 0) {
    blocks.push(createHash("sha256").update(new Uint8Array(0)).digest("hex"));
  } else {
    for (let offset = 0; offset < content.byteLength; offset += blockSize) {
      const slice = content.subarray(
        offset,
        Math.min(content.byteLength, offset + blockSize),
      );
      blocks.push(createHash("sha256").update(slice).digest("hex"));
    }
  }
  return {
    algorithm: "SHA256",
    hash: fullHash,
    blockSize,
    blocks,
  };
}

export function encodeAsarHeader(headerObj: AsarDirectoryNode): Uint8Array {
  const jsonBytes = Buffer.from(JSON.stringify(headerObj), "utf8");
  const paddedJsonLen = align4(jsonBytes.byteLength);
  const headerObjSize = paddedJsonLen + 4;
  const headerSize = headerObjSize + 4;
  const out = Buffer.alloc(16 + paddedJsonLen, 0);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerSize, 4);
  out.writeUInt32LE(headerObjSize, 8);
  out.writeUInt32LE(jsonBytes.byteLength, 12);
  jsonBytes.copy(out, 16);
  return out;
}

export function parseAsarHeader(fd: number): {
  header: AsarDirectoryNode;
  dataOffset: number;
} {
  const preamble = Buffer.alloc(16);
  const read = readSync(fd, preamble, 0, 16, 0);
  if (read !== 16) {
    throw new Error(`Invalid asar archive: expected 16-byte preamble, got ${read}`);
  }
  const pickleSize = preamble.readUInt32LE(0);
  if (pickleSize !== 4) {
    throw new Error(`Unsupported asar preamble size: ${pickleSize}`);
  }
  const headerSize = preamble.readUInt32LE(4);
  const jsonLen = preamble.readUInt32LE(12);
  const dataOffset = 8 + headerSize;
  const jsonBuf = Buffer.alloc(jsonLen);
  const readJson = readSync(fd, jsonBuf, 0, jsonLen, 16);
  if (readJson !== jsonLen) {
    throw new Error(`Truncated asar header JSON: expected ${jsonLen}, got ${readJson}`);
  }
  const parsed = JSON.parse(jsonBuf.toString("utf8")) as AsarDirectoryNode;
  if (!isDirectoryNode(parsed)) {
    throw new Error("Invalid asar root header: missing files map");
  }
  return { header: parsed, dataOffset };
}

/**
 * Patch Quark 3.2.x `dist/main/main.js` to shrink disk cache and neutralize
 * non-essential background processes unless explicitly opted back in via env.
 */
export function patchQuarkMainJs(source: string): {
  code: string;
  changed: boolean;
} {
  let code = source;

  // 1. Reduce hardcoded 256 MiB Chromium disk cache switch to 16 MiB.
  code = code.replace(
    /(appendSwitch\(\s*["']disk-cache-size["']\s*,\s*["'])268435456(["']\s*\))/g,
    "$116777216$2",
  );

  // 2. Neutralize pre-spawned hidden `share-link-window.html` BrowserWindow.
  code = code.replace(
    /\(0,\s*([A-Za-z_$][\w$]*)\.createBackgroundShareWindow\)\(\)/g,
    '(process.env.QUARK_KEEP_BG_SHARE==="1"?(0,$1.createBackgroundShareWindow)():void 0)',
  );

  // 3. Neutralize forked `../server/index.js` background Node child process.
  code = code.replace(
    /\b([A-Za-z_$][\w$]*)\.default\.init\(3e3\)/g,
    '(process.env.QUARK_KEEP_LOCAL_SERVER==="1"?$1.default.init(3e3):void 0)',
  );

  // 4. Neutralize 10s delayed background auto-updater timer.
  code = code.replace(
    /setTimeout\(\(\(\)=>\{([A-Za-z_$][\w$]*)\.default\.init\(\)\}\),\s*1e4\)/g,
    '(process.env.QUARK_KEEP_AUTO_UPDATER==="1"?setTimeout((()=>{$1.default.init()}),1e4):void 0)',
  );

  return { code, changed: code !== source };
}

interface PendingPayloadChunk {
  kind: "slice" | "buffer";
  srcOffset?: number;
  size: number;
  buffer?: Uint8Array;
}

export function optimizeAsarArchive(
  asarPath: string,
  stats: OptimizeStats,
): void {
  if (!existsSync(asarPath)) return;
  const beforeSize = lstatSync(asarPath).size;
  stats.asarBeforeBytes += beforeSize;

  const unpackedRoot = `${asarPath}.unpacked`;
  const srcFd = openSync(asarPath, "r");
  let parsedHeader: AsarDirectoryNode;
  let srcDataOffset: number;
  try {
    const parsed = parseAsarHeader(srcFd);
    parsedHeader = parsed.header;
    srcDataOffset = parsed.dataOffset;

    const chunks: PendingPayloadChunk[] = [];
    let nextOffset = 0;

    const transformDir = (
      dirNode: AsarDirectoryNode,
      relPrefix: string,
    ): AsarDirectoryNode => {
      const outFiles: Record<string, AsarNode> = {};
      for (const [name, child] of Object.entries(dirNode.files)) {
        const relPath = relPrefix ? `${relPrefix}/${name}` : name;
        if (isDirectoryNode(child)) {
          const transformed = transformDir(child, relPath);
          outFiles[name] = transformed;
          continue;
        }

        const ext = extname(name).toLowerCase();
        if (STRIP_EXTENSIONS.has(ext)) {
          stats.asarStrippedEntries += 1;
          if (child.unpacked) {
            const unpackedFile = join(unpackedRoot, relPath);
            if (existsSync(unpackedFile)) {
              rmSync(unpackedFile, { force: true });
            }
          }
          continue;
        }

        if (child.unpacked) {
          outFiles[name] = { ...child };
          continue;
        }

        const origOffset = Number(child.offset ?? "0");
        const origSize = child.size;

        if (relPath === "dist/main/main.js") {
          const rawBuf = Buffer.alloc(origSize);
          const got = readSync(
            srcFd,
            rawBuf,
            0,
            origSize,
            srcDataOffset + origOffset,
          );
          if (got !== origSize) {
            throw new Error(`Short read on ${relPath}: expected ${origSize}, got ${got}`);
          }
          const patched = patchQuarkMainJs(rawBuf.toString("utf8"));
          const finalBuf = patched.changed
            ? Buffer.from(patched.code, "utf8")
            : rawBuf;
          if (patched.changed) {
            stats.mainJsPatched = true;
          }
          const newNode: AsarFileNode = {
            ...child,
            size: finalBuf.byteLength,
            offset: String(nextOffset),
          };
          if (child.integrity) {
            newNode.integrity = computeAsarIntegrity(
              finalBuf,
              child.integrity.blockSize || 4 * 1024 * 1024,
            );
          }
          outFiles[name] = newNode;
          chunks.push({
            kind: "buffer",
            size: finalBuf.byteLength,
            buffer: finalBuf,
          });
          nextOffset += finalBuf.byteLength;
          continue;
        }

        outFiles[name] = {
          ...child,
          size: origSize,
          offset: String(nextOffset),
        };
        chunks.push({
          kind: "slice",
          srcOffset: srcDataOffset + origOffset,
          size: origSize,
        });
        nextOffset += origSize;
      }
      return { files: outFiles };
    };

    const newHeader = transformDir(parsedHeader, "");
    const encodedHeader = encodeAsarHeader(newHeader);
    const tmpPath = `${asarPath}.opt.tmp`;
    const dstFd = openSync(tmpPath, "w", 0o644);
    const copyBuf = Buffer.alloc(1024 * 1024);

    try {
      writeSync(dstFd, encodedHeader, 0, encodedHeader.byteLength);
      for (const chunk of chunks) {
        if (chunk.size === 0) continue;
        if (chunk.kind === "buffer" && chunk.buffer) {
          writeSync(dstFd, chunk.buffer, 0, chunk.buffer.byteLength);
        } else if (chunk.kind === "slice" && chunk.srcOffset !== undefined) {
          let remaining = chunk.size;
          let pos = chunk.srcOffset;
          while (remaining > 0) {
            const toRead = Math.min(copyBuf.byteLength, remaining);
            const n = readSync(srcFd, copyBuf, 0, toRead, pos);
            if (n <= 0) {
              throw new Error(`Unexpected EOF copying asar payload at ${pos}`);
            }
            writeSync(dstFd, copyBuf, 0, n);
            pos += n;
            remaining -= n;
          }
        }
      }
    } finally {
      closeSync(dstFd);
    }

    renameSync(tmpPath, asarPath);
  } finally {
    closeSync(srcFd);
  }

  const afterSize = lstatSync(asarPath).size;
  stats.asarAfterBytes += afterSize;
}

function hashFileSha256(filePath: string): string {
  const fd = openSync(filePath, "r");
  const hash = createHash("sha256");
  const buf = Buffer.alloc(256 * 1024);
  try {
    while (true) {
      const n = readSync(fd, buf, 0, buf.byteLength, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function walkTree(
  root: string,
  onFile: (fullPath: string, st: Stats) => void,
): void {
  if (!existsSync(root)) return;
  const entries = readdirSync(root).sort();
  for (const entry of entries) {
    const fullPath = join(root, entry);
    let st: Stats;
    try {
      st = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      walkTree(fullPath, onFile);
    } else if (st.isFile()) {
      onFile(fullPath, st);
    }
  }
}

export function optimizeSparkBottle(
  sparkBottleDir: string,
  wineDir?: string,
): OptimizeStats {
  const stats: OptimizeStats = {
    removedFiles: 0,
    removedBytes: 0,
    hardlinkedFiles: 0,
    hardlinkedBytes: 0,
    asarBeforeBytes: 0,
    asarAfterBytes: 0,
    asarStrippedEntries: 0,
    mainJsPatched: false,
  };

  // 1. Normalize Spark user profile template directory.
  const templateUserDir = join(sparkBottleDir, "drive_c/users/@current_user@");
  const wineUserDir = join(sparkBottleDir, "drive_c/users/wineuser");
  if (existsSync(templateUserDir)) {
    if (!existsSync(wineUserDir)) {
      renameSync(templateUserDir, wineUserDir);
    } else {
      rmSync(templateUserDir, { recursive: true, force: true });
    }
  }

  // 2. Remove dead installer/license/debug files and discover app.asar archives.
  const asarPaths: string[] = [];
  walkTree(sparkBottleDir, (fullPath, st) => {
    const name = basename(fullPath);
    const ext = extname(name).toLowerCase();
    if (name === "app.asar") {
      asarPaths.push(fullPath);
      return;
    }
    if (LOOSE_REMOVAL_NAMES.has(name) || STRIP_EXTENSIONS.has(ext)) {
      unlinkSync(fullPath);
      stats.removedFiles += 1;
      stats.removedBytes += st.size;
    }
  });

  // 3. Repack and patch resources/app.asar archives.
  asarPaths.sort();
  for (const asarPath of asarPaths) {
    optimizeAsarArchive(asarPath, stats);
  }

  // 4. Hardlink duplicate files >= 64 KiB across sparkBottleDir.
  const bySize = new Map<number, string[]>();
  walkTree(sparkBottleDir, (fullPath, st) => {
    if (st.size < HARDLINK_MIN_BYTES) return;
    const bucket = bySize.get(st.size);
    if (bucket) bucket.push(fullPath);
    else bySize.set(st.size, [fullPath]);
  });

  for (const [size, candidates] of bySize.entries()) {
    if (candidates.length < 2) continue;
    candidates.sort();
    const canonicalByHash = new Map<string, { path: string; ino: number }>();
    for (const filePath of candidates) {
      let st: Stats;
      try {
        st = lstatSync(filePath);
      } catch {
        continue;
      }
      const digest = hashFileSha256(filePath);
      const canonical = canonicalByHash.get(digest);
      if (!canonical) {
        canonicalByHash.set(digest, { path: filePath, ino: st.ino });
        continue;
      }
      if (canonical.ino === st.ino) {
        continue;
      }
      const tmpLink = `${filePath}.dedup.tmp`;
      try {
        rmSync(tmpLink, { force: true });
        linkSync(canonical.path, tmpLink);
        renameSync(tmpLink, filePath);
        stats.hardlinkedFiles += 1;
        stats.hardlinkedBytes += size;
      } catch {
        rmSync(tmpLink, { force: true });
      }
    }
  }

  // 5. Optional deepin-wine8 cleanup: drop static `.a` libs and docs/manpages.
  if (wineDir && existsSync(wineDir)) {
    for (const docSubdir of ["share/doc", "share/man", "include"]) {
      const target = join(wineDir, docSubdir);
      if (existsSync(target)) {
        rmSync(target, { recursive: true, force: true });
      }
    }
    walkTree(wineDir, (fullPath, st) => {
      const ext = extname(fullPath).toLowerCase();
      if (ext === ".a" || ext === ".la") {
        unlinkSync(fullPath);
        stats.removedFiles += 1;
        stats.removedBytes += st.size;
      }
    });
  }

  return stats;
}

if (import.meta.main) {
  const sparkBottleDir = process.argv[2];
  const wineDir = process.argv[3];
  if (!sparkBottleDir) {
    console.error(
      "usage: optimize-spark-bottle.ts <spark-bottle-dir> [deepin-wine-dir]",
    );
    process.exit(2);
  }
  const result = optimizeSparkBottle(sparkBottleDir, wineDir);
  const mb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(2);
  console.log(
    `[optimize-spark-bottle] removed=${result.removedFiles} (${mb(result.removedBytes)} MiB), ` +
      `asar=${mb(result.asarBeforeBytes)}->${mb(result.asarAfterBytes)} MiB ` +
      `(stripped=${result.asarStrippedEntries}, mainJsPatched=${result.mainJsPatched}), ` +
      `hardlinked=${result.hardlinkedFiles} (${mb(result.hardlinkedBytes)} MiB)`,
  );
}
