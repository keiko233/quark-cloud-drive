// Linux memory reclamation helpers invoked after stopping Wine/Quark.
//
// In cgroup v2 containers, `docker stats` reports `memory.current - inactive_file`,
// which STILL includes `active_file` (read-only mmap/binary pages promoted to
// the active LRU list when Wine + Electron 18 boot, often 150–200 MiB) and
// glibc heap arenas. Calling `posix_fadvise(fd, 0, 0, POSIX_FADV_DONTNEED)` on
// hot Wine/Quark binaries and `malloc_trim(0)` after `Bun.gc(true)` evicts
// those pages without requiring root `drop_caches` privileges.

import { dlopen, FFIType } from "bun:ffi";
import { closeSync, existsSync, lstatSync, openSync, readdirSync } from "node:fs";
import { join } from "node:path";

const POSIX_FADV_DONTNEED = 4;
const DEFAULT_MIN_EVICT_BYTES = 256 * 1024; // 256 KiB
const DEFAULT_MAX_EVICT_FILES = 512;

interface LibcSymbols {
  posix_fadvise(fd: number, offset: number, len: number, advice: number): number;
  malloc_trim(pad: number): number;
}

let cachedLibc: LibcSymbols | null | undefined;

function getLibc(): LibcSymbols | null {
  if (cachedLibc !== undefined) return cachedLibc;
  if (process.platform !== "linux") {
    cachedLibc = null;
    return null;
  }
  try {
    const lib = dlopen("libc.so.6", {
      posix_fadvise: {
        args: [FFIType.i32, FFIType.i64, FFIType.i64, FFIType.i32],
        returns: FFIType.i32,
      },
      malloc_trim: {
        args: [FFIType.u64],
        returns: FFIType.i32,
      },
    });
    cachedLibc = {
      posix_fadvise: (fd, offset, len, advice) =>
        lib.symbols.posix_fadvise(fd, offset, len, advice),
      malloc_trim: (pad) => lib.symbols.malloc_trim(pad),
    };
  } catch {
    cachedLibc = null;
  }
  return cachedLibc;
}

/** Return free glibc heap arenas to the OS (`malloc_trim(0)`). */
export function trimAllocatorMemory(): boolean {
  const libc = getLibc();
  if (!libc) return false;
  try {
    return libc.malloc_trim(0) !== 0;
  } catch {
    return false;
  }
}

export interface EvictCacheOptions {
  minBytes?: number;
  maxFiles?: number;
}

export interface EvictCacheResult {
  files: number;
  bytes: number;
}

/**
 * Hint the Linux kernel (`POSIX_FADV_DONTNEED`) to drop clean page-cache pages
 * for regular files >= `minBytes` under `roots`. Safe and unprivileged.
 */
export function evictFilePageCache(
  roots: readonly string[],
  options: EvictCacheOptions = {},
): EvictCacheResult {
  const libc = getLibc();
  if (!libc) return { files: 0, bytes: 0 };

  const minBytes = options.minBytes ?? DEFAULT_MIN_EVICT_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_EVICT_FILES;
  let files = 0;
  let bytes = 0;

  const stack: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (!root || seen.has(root) || !existsSync(root)) continue;
    seen.add(root);
    stack.push(root);
  }

  while (stack.length > 0 && files < maxFiles) {
    const current = stack.pop()!;
    let st;
    try {
      st = lstatSync(current);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      let entries: string[];
      try {
        entries = readdirSync(current);
      } catch {
        continue;
      }
      for (const entry of entries) {
        stack.push(join(current, entry));
      }
      continue;
    }
    if (!st.isFile() || st.size < minBytes) continue;

    let fd = -1;
    try {
      fd = openSync(current, "r");
      if (libc.posix_fadvise(fd, 0, 0, POSIX_FADV_DONTNEED) === 0) {
        files += 1;
        bytes += st.size;
      }
    } catch {
      // Unreadable or vanished file — ignore.
    } finally {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }

  return { files, bytes };
}

export interface ReclaimResult {
  evictedFiles: number;
  evictedBytes: number;
  trimmed: boolean;
}

/**
 * Reclaim Wine/Quark page cache, run synchronous JSC GC, and trim glibc arenas.
 */
export function reclaimAfterQuarkStop(
  roots: readonly string[],
): ReclaimResult {
  const { files, bytes } = evictFilePageCache(roots);
  try {
    Bun.gc(true);
  } catch {
    // ignore
  }
  const trimmed = trimAllocatorMemory();
  return {
    evictedFiles: files,
    evictedBytes: bytes,
    trimmed,
  };
}
