import { expect, test } from "bun:test";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AsarDirectoryNode,
  computeAsarIntegrity,
  encodeAsarHeader,
  optimizeSparkBottle,
  parseAsarHeader,
  patchQuarkMainJs,
} from "./optimize-spark-bottle.ts";

function buildTestAsar(
  asarPath: string,
  entries: Array<{
    path: string;
    content?: Uint8Array;
    unpacked?: boolean;
    withIntegrity?: boolean;
  }>,
): void {
  const root: AsarDirectoryNode = { files: {} };
  const payloads: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const segments = entry.path.split("/");
    let cursor = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      let next = cursor.files[seg];
      if (!next || !("files" in next)) {
        next = { files: {} };
        cursor.files[seg] = next;
      }
      cursor = next;
    }
    const leaf = segments[segments.length - 1]!;
    if (entry.unpacked) {
      cursor.files[leaf] = {
        size: entry.content?.byteLength ?? 128,
        unpacked: true,
      };
    } else {
      const data = entry.content ?? new Uint8Array(0);
      cursor.files[leaf] = {
        size: data.byteLength,
        offset: String(offset),
        ...(entry.withIntegrity
          ? { integrity: computeAsarIntegrity(data) }
          : {}),
      };
      payloads.push(data);
      offset += data.byteLength;
    }
  }

  const header = encodeAsarHeader(root);
  const totalPayload = payloads.reduce((acc, p) => acc + p.byteLength, 0);
  const full = Buffer.alloc(header.byteLength + totalPayload);
  Buffer.from(header).copy(full, 0);
  let pos = header.byteLength;
  for (const payload of payloads) {
    Buffer.from(payload).copy(full, pos);
    pos += payload.byteLength;
  }
  writeFileSync(asarPath, full);
}

test("patchQuarkMainJs shrinks disk cache and gates background services behind env vars", () => {
  const sample = [
    'o.app.commandLine.appendSwitch("disk-cache-size","268435456");',
    "w.default.init(3e3);",
    "(0,N.createBackgroundShareWindow)();",
    "setTimeout((()=>{f.default.init()}),1e4);",
  ].join("\n");

  const { code, changed } = patchQuarkMainJs(sample);
  expect(changed).toBe(true);
  expect(code).toContain('"disk-cache-size","16777216"');
  expect(code).toContain('process.env.QUARK_KEEP_LOCAL_SERVER==="1"');
  expect(code).toContain('process.env.QUARK_KEEP_BG_SHARE==="1"');
  expect(code).toContain('process.env.QUARK_KEEP_AUTO_UPDATER==="1"');
  // Validate patched code parses as legal JavaScript.
  expect(() => new Function("o", "w", "N", "f", code)).not.toThrow();
});

test("optimizeSparkBottle repacks app.asar, preserves unpacked nodes, and hardlinks duplicate DLLs", () => {
  const dir = mkdtempSync(join(tmpdir(), "spark-opt-test-"));
  try {
    const templateUser = join(dir, "drive_c/users/@current_user@/Downloads");
    const appDir = join(
      dir,
      "drive_c/Program Files (x86)/quark-cloud-drive/resources",
    );
    const flutterA = join(dir, "drive_c/Program Files/Common Files/flutter");
    const flutterB = join(appDir, "assets/flutter");
    mkdirSync(templateUser, { recursive: true });
    mkdirSync(flutterA, { recursive: true });
    mkdirSync(flutterB, { recursive: true });
    mkdirSync(join(appDir, "app.asar.unpacked/native"), { recursive: true });

    // Create 128 KiB identical files in two directories to verify hardlinking.
    const sharedDll = Buffer.alloc(128 * 1024, 0x5a);
    const dllPathA = join(flutterA, "flutter_windows.dll");
    const dllPathB = join(flutterB, "flutter_windows.dll");
    writeFileSync(dllPathA, sharedDll);
    writeFileSync(dllPathB, sharedDll);
    expect(lstatSync(dllPathA).ino).not.toBe(lstatSync(dllPathB).ino);

    // Create removable bloat files.
    writeFileSync(
      join(dir, "drive_c/Program Files (x86)/quark-cloud-drive/LICENSES.chromium.html"),
      "licenses",
    );
    writeFileSync(
      join(appDir, "app.asar.unpacked/native/xdrive.ilk"),
      Buffer.alloc(4096, 1),
    );
    writeFileSync(
      join(appDir, "app.asar.unpacked/native/addon.node"),
      Buffer.from("keep-native-addon"),
    );

    const mainJs = Buffer.from(
      'o.app.commandLine.appendSwitch("disk-cache-size","268435456");w.default.init(3e3);(0,N.createBackgroundShareWindow)();',
      "utf8",
    );
    const rendererJs = Buffer.from("console.log('renderer ok');", "utf8");
    const asarPath = join(appDir, "app.asar");

    buildTestAsar(asarPath, [
      { path: "dist/main/main.js", content: mainJs, withIntegrity: true },
      { path: "dist/renderer/index.js", content: rendererJs, withIntegrity: true },
      {
        path: "node_modules/@ali/xdrive/build/Release/xdrive.ilk",
        content: Buffer.alloc(32 * 1024, 0xaa),
      },
      {
        path: "node_modules/@ali/ulog/libulog.dylib",
        content: Buffer.alloc(16 * 1024, 0xbb),
      },
      { path: "native/xdrive.ilk", unpacked: true },
      { path: "native/addon.node", unpacked: true },
    ]);

    const result = optimizeSparkBottle(dir);

    expect(existsSync(join(dir, "drive_c/users/wineuser/Downloads"))).toBe(true);
    expect(existsSync(join(dir, "drive_c/users/@current_user@"))).toBe(false);
    expect(lstatSync(dllPathA).ino).toBe(lstatSync(dllPathB).ino);
    expect(result.hardlinkedFiles).toBe(1);
    expect(result.asarStrippedEntries).toBe(3);
    expect(result.mainJsPatched).toBe(true);
    expect(result.asarAfterBytes).toBeLessThan(result.asarBeforeBytes);
    expect(existsSync(join(appDir, "app.asar.unpacked/native/xdrive.ilk"))).toBe(false);
    expect(existsSync(join(appDir, "app.asar.unpacked/native/addon.node"))).toBe(true);

    // Verify repacked asar header & file payloads read back cleanly.
    const fd = openSync(asarPath, "r");
    try {
      const { header, dataOffset } = parseAsarHeader(fd);
      const distDir = header.files["dist"] as AsarDirectoryNode;
      const mainDir = distDir.files["main"] as AsarDirectoryNode;
      const mainNode = mainDir.files["main.js"] as {
        size: number;
        offset: string;
        integrity?: { hash: string };
      };
      const mainOut = Buffer.alloc(mainNode.size);
      readSync(fd, mainOut, 0, mainNode.size, dataOffset + Number(mainNode.offset));
      expect(mainOut.toString("utf8")).toContain('"16777216"');
      expect(mainNode.integrity?.hash).toBe(computeAsarIntegrity(mainOut).hash);

      const rendererDir = distDir.files["renderer"] as AsarDirectoryNode;
      const rendererNode = rendererDir.files["index.js"] as {
        size: number;
        offset: string;
      };
      const rendererOut = Buffer.alloc(rendererNode.size);
      readSync(
        fd,
        rendererOut,
        0,
        rendererNode.size,
        dataOffset + Number(rendererNode.offset),
      );
      expect(rendererOut.toString("utf8")).toBe("console.log('renderer ok');");

      const nativeDir = header.files["native"] as AsarDirectoryNode;
      expect(nativeDir.files["xdrive.ilk"]).toBeUndefined();
      expect(nativeDir.files["addon.node"]).toEqual({ size: 128, unpacked: true });
    } finally {
      closeSync(fd);
    }

    expect(readFileSync(dllPathB).equals(sharedDll)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("optimizeSparkBottle produces byte-identical app.asar across independent runs", () => {
  const runOnce = (): Buffer => {
    const dir = mkdtempSync(join(tmpdir(), "spark-opt-det-"));
    try {
      const appDir = join(
        dir,
        "drive_c/Program Files (x86)/quark-cloud-drive/resources",
      );
      mkdirSync(appDir, { recursive: true });
      const asarPath = join(appDir, "app.asar");
      buildTestAsar(asarPath, [
        {
          path: "dist/main/main.js",
          content: Buffer.from(
            'o.app.commandLine.appendSwitch("disk-cache-size","268435456");w.default.init(3e3);',
            "utf8",
          ),
          withIntegrity: true,
        },
        {
          path: "dist/renderer/index.js",
          content: Buffer.from("console.log('ok');", "utf8"),
          withIntegrity: true,
        },
        {
          path: "debug.pdb",
          content: Buffer.alloc(1024, 0xee),
        },
      ]);
      optimizeSparkBottle(dir);
      return readFileSync(asarPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const first = runOnce();
  const second = runOnce();
  expect(first.equals(second)).toBe(true);
});
