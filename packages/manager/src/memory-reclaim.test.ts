import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  evictFilePageCache,
  reclaimAfterQuarkStop,
  trimAllocatorMemory,
} from "./memory-reclaim.ts";

test("evictFilePageCache advises kernel on regular files meeting minBytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "quark-evict-"));
  try {
    writeFileSync(join(dir, "small.bin"), new Uint8Array(1024));
    writeFileSync(join(dir, "large.bin"), new Uint8Array(300 * 1024));

    const res = evictFilePageCache([dir], { minBytes: 256 * 1024 });
    if (process.platform === "linux") {
      expect(res.files).toBe(1);
      expect(res.bytes).toBe(300 * 1024);
    } else {
      expect(res.files).toBe(0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reclaimAfterQuarkStop runs safely on missing paths and trims allocator", () => {
  const res = reclaimAfterQuarkStop(["/nonexistent/quark-path"]);
  expect(res.evictedFiles).toBe(0);
  expect(typeof res.trimmed).toBe("boolean");
  expect(typeof trimAllocatorMemory()).toBe("boolean");
});
