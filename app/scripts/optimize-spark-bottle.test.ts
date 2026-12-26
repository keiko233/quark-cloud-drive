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
  patchQuarkRendererHtml,
  patchQuarkRendererJs,
} from "./optimize-spark-bottle.ts";

const SAMPLE_QUARK_RENDERER_HTML =
  '<!DOCTYPE html><html><head><meta charset=utf-8><meta http-equiv=Content-Security-Policy content="script-src \'self\' \'unsafe-inline\'; worker-src \'self\' file:"><title>夸克网盘</title><script defer=defer src=./index.js></script><link href=./index.css rel=stylesheet></head>';

type FilterPutTasksFn = (
  storeName: string,
  items: unknown[],
  flushFn: (items: unknown[]) => void,
) => unknown[];

type RemoveTasksFn = (storeName: string, items: unknown[]) => void;

interface FakeClassList {
  add(name: string): void;
  remove(name: string): void;
  contains(name: string): boolean;
}

function createFakeClassList(): FakeClassList {
  const values = new Set<string>();
  return {
    add(name: string) {
      values.add(name);
    },
    remove(name: string) {
      values.delete(name);
    },
    contains(name: string) {
      return values.has(name);
    },
  };
}

class FakeElement {
  id = "";
  textContent = "";
  readonly children: FakeElement[] = [];
  readonly classList: FakeClassList = createFakeClassList();

  constructor(readonly tagName: string) {}

  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    return child;
  }
}

class FakeClock {
  now = 0;
  private nextId = 1;
  private readonly tasks = new Map<
    number,
    { fn: () => void; at: number; intervalMs: number | null }
  >();

  setTimeout = (fn: () => void, ms?: number): number => {
    const delay = Math.max(0, Number(ms) || 0);
    const id = this.nextId;
    this.nextId += 1;
    this.tasks.set(id, { fn, at: this.now + delay, intervalMs: null });
    return id;
  };

  clearTimeout = (id: number): void => {
    this.tasks.delete(id);
  };

  setInterval = (fn: () => void, ms?: number): number => {
    const delay = Math.max(1, Number(ms) || 1);
    const id = this.nextId;
    this.nextId += 1;
    this.tasks.set(id, { fn, at: this.now + delay, intervalMs: delay });
    return id;
  };

  clearInterval = (id: number): void => {
    this.tasks.delete(id);
  };

  advance(ms: number): void {
    const target = this.now + ms;
    while (true) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, task] of this.tasks) {
        if (task.at <= target && task.at < nextAt) {
          nextAt = task.at;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const task = this.tasks.get(nextId)!;
      this.now = nextAt;
      if (task.intervalMs === null) {
        this.tasks.delete(nextId);
      } else {
        task.at = this.now + task.intervalMs;
      }
      task.fn();
    }
    this.now = target;
  }
}

interface FakeWindow {
  location: { search: string; hash: string };
  store?: { getState: () => { user?: { isLogin?: boolean } } };
  requestAnimationFrame: (cb: (time: number) => void) => number;
  cancelAnimationFrame: (id: number) => void;
  addEventListener: (type: string, listener: () => void) => void;
  emit: (type: string) => void;
  __QUARK_SET_RENDER_HIDDEN__?: (hidden: boolean) => boolean;
  __QUARK_FLUSH_IDB__?: () => number;
  __QUARK_FILTER_PUT_TASKS__?: FilterPutTasksFn;
  __QUARK_REMOVE_TASKS__?: RemoveTasksFn;
}

function extractRendererPatchScript(html: string): string {
  const match = html.match(
    /<script id="quark-headless-render-patch">([\s\S]*?)<\/script>/,
  );
  if (!match) throw new Error("missing injected renderer patch script");
  return match[1]!;
}

function runRendererShim(
  html: string,
  options: {
    env?: Record<string, string>;
    search?: string;
    hash?: string;
    store?: { getState: () => { user?: { isLogin?: boolean } } };
  } = {},
) {
  const script = extractRendererPatchScript(html);
  const clock = new FakeClock();
  const head = new FakeElement("head");
  const documentElement = new FakeElement("html");
  const findById = (root: FakeElement, id: string): FakeElement | null => {
    if (root.id === id) return root;
    for (const child of root.children) {
      const found = findById(child, id);
      if (found) return found;
    }
    return null;
  };
  const documentObj = {
    head,
    documentElement,
    createElement: (tagName: string) => new FakeElement(tagName),
    getElementById: (id: string) =>
      findById(head, id) ?? findById(documentElement, id),
  };
  const listeners = new Map<string, Array<() => void>>();
  const nativeRafCalls: Array<{ id: number; cb: (time: number) => void }> = [];
  const nativeCancelCalls: number[] = [];
  let nativeRafSequence = 500;
  const windowObj: FakeWindow = {
    location: { search: options.search ?? "", hash: options.hash ?? "" },
    store: options.store,
    requestAnimationFrame: (cb: (time: number) => void) => {
      const id = nativeRafSequence;
      nativeRafSequence += 1;
      nativeRafCalls.push({ id, cb });
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      nativeCancelCalls.push(id);
    },
    addEventListener: (type: string, listener: () => void) => {
      const entries = listeners.get(type) ?? [];
      entries.push(listener);
      listeners.set(type, entries);
    },
    emit: (type: string) => {
      for (const listener of listeners.get(type) ?? []) listener();
    },
  };
  const originalRaf = windowObj.requestAnimationFrame;
  const originalCancel = windowObj.cancelAnimationFrame;
  const runner = new Function(
    "window",
    "document",
    "process",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "performance",
    "Date",
    script,
  );
  runner(
    windowObj,
    documentObj,
    { env: options.env ?? {} },
    clock.setTimeout,
    clock.clearTimeout,
    clock.setInterval,
    clock.clearInterval,
    { now: () => clock.now },
    { now: () => clock.now },
  );
  return {
    window: windowObj,
    document: documentObj,
    clock,
    nativeRafCalls,
    nativeCancelCalls,
    originalRaf,
    originalCancel,
  };
}

function buildRendererJsFixture(): string {
  return [
    "function makeDboModule(){",
    "const t={};",
    "t.default=function(e,t){const n=e+t;",
    "const r=globalThis.__TEST_OPEN_TX__;",
    "return{",
    'removeTasks:async function(e){const{tr:t,os:n}=await r("readwrite");e.forEach((e=>{n.delete(e.id)})),t.commit()},',
    'putTasks:async function(e){Date.now();const{tr:t,os:n}=await r("readwrite");e.forEach((e=>{try{n.put(e)}catch(e){console.log("error",e)}})),t.commit()}',
    "};",
    "};",
    "return t;",
    "}",
  ].join("");
}

function installFakeTransactionOpener() {
  const calls: Array<{
    mode: string;
    puts: unknown[];
    deletes: unknown[];
    commits: number;
  }> = [];
  const g = globalThis as Record<string, unknown>;
  const previous = g.__TEST_OPEN_TX__;
  g.__TEST_OPEN_TX__ = async (mode: string) => {
    const record = {
      mode,
      puts: [] as unknown[],
      deletes: [] as unknown[],
      commits: 0,
    };
    calls.push(record);
    return {
      tr: {
        commit: () => {
          record.commits += 1;
        },
      },
      os: {
        put: (item: unknown) => {
          record.puts.push(item);
        },
        delete: (id: unknown) => {
          record.deletes.push(id);
        },
      },
    };
  };
  return {
    calls,
    restore: () => {
      if (previous === undefined) delete g.__TEST_OPEN_TX__;
      else g.__TEST_OPEN_TX__ = previous;
    },
  };
}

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
    't.windowRegister.set("browserDownloadFloating",{id:"bd",windowOptions:{webPreferences:p},autoLoading:!0});',
    't.windowRegister.set("deviceDetect",{id:"dd",windowOptions:{titleBarStyle:void 0,alwaysOnTop:!0},autoLoading:!0});',
    't.windowRegister.set("share",{id:"s",windowOptions:{},autoLoading:!0});',
    "const untouched={autoLoading:!0};",
  ].join("\n");

  const { code, changed } = patchQuarkMainJs(sample);
  expect(changed).toBe(true);
  expect(code).toContain('"disk-cache-size","16777216"');
  expect(code).toContain('process.env.QUARK_KEEP_LOCAL_SERVER==="1"');
  expect(code).toContain('process.env.QUARK_KEEP_BG_SHARE==="1"');
  expect(code).toContain('process.env.QUARK_KEEP_AUTO_UPDATER==="1"');
  expect(code.match(/QUARK_KEEP_BG_WINDOWS/g)).toHaveLength(2);
  expect(code).toContain(
    't.windowRegister.set("browserDownloadFloating",{id:"bd",windowOptions:{webPreferences:p},autoLoading:process.env.QUARK_KEEP_BG_WINDOWS==="1"});',
  );
  expect(code).toContain(
    't.windowRegister.set("deviceDetect",{id:"dd",windowOptions:{titleBarStyle:void 0,alwaysOnTop:!0},autoLoading:process.env.QUARK_KEEP_BG_WINDOWS==="1"});',
  );
  expect(code).toContain(
    't.windowRegister.set("share",{id:"s",windowOptions:{},autoLoading:!0});',
  );
  expect(code).toContain("const untouched={autoLoading:!0};");
  // Validate patched code parses as legal JavaScript.
  expect(() => new Function("o", "w", "N", "f", "t", "p", code)).not.toThrow();

  const again = patchQuarkMainJs(code);
  expect(again.changed).toBe(false);
  expect(again.code).toBe(code);
});

test("patchQuarkRendererHtml injects one inline shim before index.js and falls back to head", () => {
  const patched = patchQuarkRendererHtml(SAMPLE_QUARK_RENDERER_HTML);
  expect(patched.changed).toBe(true);
  const scriptIndex = patched.code.indexOf(
    '<script id="quark-headless-render-patch">',
  );
  const deferIndex = patched.code.indexOf(
    "<script defer=defer src=./index.js></script>",
  );
  expect(scriptIndex).toBeGreaterThan(-1);
  expect(scriptIndex).toBeLessThan(deferIndex);
  expect(
    patched.code.match(/id="quark-headless-render-patch"/g),
  ).toHaveLength(1);
  expect(() => new Function(extractRendererPatchScript(patched.code))).not.toThrow();

  const second = patchQuarkRendererHtml(patched.code);
  expect(second.changed).toBe(false);
  expect(second.code).toBe(patched.code);

  const fallback = patchQuarkRendererHtml(
    '<!doctype html><html><head data-x="1"><script type="module" src="./index.js"></script></head><body></body></html>',
  );
  expect(fallback.changed).toBe(true);
  const fallbackScriptIndex = fallback.code.indexOf(
    '<script id="quark-headless-render-patch">',
  );
  expect(fallbackScriptIndex).toBeGreaterThan(
    fallback.code.indexOf('<head data-x="1">'),
  );
  expect(fallbackScriptIndex).toBeLessThan(
    fallback.code.indexOf('<script type="module"'),
  );

  const noAnchor = "<!doctype html><html><body>no head</body></html>";
  expect(patchQuarkRendererHtml(noAnchor)).toEqual({
    code: noAnchor,
    changed: false,
  });
});

test("renderer shim leaves the page untouched when QUARK_KEEP_RENDER=1", () => {
  const patched = patchQuarkRendererHtml(SAMPLE_QUARK_RENDERER_HTML);
  const env = runRendererShim(patched.code, {
    env: { QUARK_KEEP_RENDER: "1" },
    search: "?uid=abc123",
  });
  expect(env.document.head.children).toHaveLength(0);
  expect(env.document.getElementById("quark-headless-render-style")).toBeNull();
  expect(env.document.documentElement.classList.contains("quark-no-render")).toBe(
    false,
  );
  expect(env.window.requestAnimationFrame).toBe(env.originalRaf);
  expect(env.window.cancelAnimationFrame).toBe(env.originalCancel);
  expect(env.window.__QUARK_SET_RENDER_HIDDEN__).toBeUndefined();
  expect(env.window.__QUARK_FILTER_PUT_TASKS__).toBeUndefined();
  expect(env.window.__QUARK_FLUSH_IDB__).toBeUndefined();
});

test("renderer shim disables animations and toggles root visibility with login state", () => {
  const patched = patchQuarkRendererHtml(SAMPLE_QUARK_RENDERER_HTML);
  const env = runRendererShim(patched.code);
  const style = env.document.getElementById("quark-headless-render-style");
  expect(style).not.toBeNull();
  expect(style!.textContent).toContain("animation:none!important");
  expect(style!.textContent).toContain("transition:none!important");
  expect(style!.textContent).toContain("scroll-behavior:auto!important");
  expect(style!.textContent).toContain("backdrop-filter:none!important");
  expect(style!.textContent).toContain("filter:none!important");
  expect(style!.textContent).toContain("box-shadow:none!important");
  expect(style!.textContent).toContain("html.quark-no-render #root");
  expect(style!.textContent).toContain(
    "html.quark-no-render .boot-section{display:none!important}",
  );

  const htmlClass = () => env.document.documentElement.classList;
  expect(htmlClass().contains("quark-no-render")).toBe(false);

  env.window.store = { getState: () => ({ user: { isLogin: true } }) };
  env.clock.advance(5000);
  expect(htmlClass().contains("quark-no-render")).toBe(true);

  env.window.store = { getState: () => ({ user: { isLogin: false } }) };
  env.clock.advance(5000);
  expect(htmlClass().contains("quark-no-render")).toBe(false);

  expect(env.window.__QUARK_SET_RENDER_HIDDEN__!(true)).toBe(true);
  expect(htmlClass().contains("quark-no-render")).toBe(true);
  expect(env.window.__QUARK_SET_RENDER_HIDDEN__!(false)).toBe(false);
  expect(htmlClass().contains("quark-no-render")).toBe(false);

  const uidEnv = runRendererShim(patched.code, {
    search: "?foo=1&uid=user-1",
  });
  expect(
    uidEnv.document.documentElement.classList.contains("quark-no-render"),
  ).toBe(true);

  const emptyUidEnv = runRendererShim(patched.code, { search: "?uid=" });
  expect(
    emptyUidEnv.document.documentElement.classList.contains("quark-no-render"),
  ).toBe(false);

  const keepRootEnv = runRendererShim(patched.code, {
    env: { QUARK_KEEP_ROOT_DOM: "1" },
    search: "?uid=user-1",
  });
  expect(keepRootEnv.window.__QUARK_SET_RENDER_HIDDEN__!(true)).toBe(false);
  expect(
    keepRootEnv.document.documentElement.classList.contains("quark-no-render"),
  ).toBe(false);
});

test("renderer shim throttles requestAnimationFrame only while render is hidden", () => {
  const patched = patchQuarkRendererHtml(SAMPLE_QUARK_RENDERER_HTML);
  const hiddenEnv = runRendererShim(patched.code, {
    env: { QUARK_RAF_THROTTLE_MS: "1000" },
    search: "?uid=user-1",
  });
  const timestamps: number[] = [];
  const throttledId = hiddenEnv.window.requestAnimationFrame((ts) => {
    timestamps.push(ts);
  });
  expect(typeof throttledId).toBe("number");
  expect(Number.isFinite(throttledId)).toBe(true);
  expect(hiddenEnv.nativeRafCalls).toHaveLength(0);
  hiddenEnv.clock.advance(999);
  expect(timestamps).toEqual([]);
  hiddenEnv.clock.advance(1);
  expect(timestamps).toEqual([1000]);

  const cancelledTimestamps: number[] = [];
  const cancelledId = hiddenEnv.window.requestAnimationFrame((ts) => {
    cancelledTimestamps.push(ts);
  });
  hiddenEnv.window.cancelAnimationFrame(cancelledId);
  hiddenEnv.clock.advance(1000);
  expect(cancelledTimestamps).toEqual([]);

  const visibleEnv = runRendererShim(patched.code);
  const nativeTimestamps: number[] = [];
  const visibleId = visibleEnv.window.requestAnimationFrame((ts) => {
    nativeTimestamps.push(ts);
  });
  expect(visibleEnv.nativeRafCalls).toHaveLength(1);
  expect(typeof visibleId).toBe("number");
  expect(Number.isFinite(visibleId)).toBe(true);
  visibleEnv.nativeRafCalls[0]!.cb(42);
  expect(nativeTimestamps).toEqual([42]);

  const cancelledVisibleId = visibleEnv.window.requestAnimationFrame(() => {});
  expect(visibleEnv.nativeRafCalls).toHaveLength(2);
  const nativeId = visibleEnv.nativeRafCalls[1]!.id;
  visibleEnv.window.cancelAnimationFrame(cancelledVisibleId);
  expect(visibleEnv.nativeCancelCalls).toEqual([nativeId]);

  const noThrottleEnv = runRendererShim(patched.code, {
    env: { QUARK_RAF_THROTTLE_MS: "0" },
    search: "?uid=user-1",
  });
  noThrottleEnv.window.requestAnimationFrame(() => {});
  expect(noThrottleEnv.nativeRafCalls).toHaveLength(1);
});

test("renderer shim IndexedDB filter throttles only download stores and flushes transitions", () => {
  const patched = patchQuarkRendererHtml(SAMPLE_QUARK_RENDERER_HTML);
  const env = runRendererShim(patched.code, {
    env: { QUARK_IDB_THROTTLE_MS: "10000" },
  });
  const filter = env.window.__QUARK_FILTER_PUT_TASKS__;
  expect(filter).toBeDefined();
  if (!filter) throw new Error("missing IndexedDB filter hook");
  const flushed: unknown[][] = [];
  const flushFn = (items: unknown[]) => {
    flushed.push(items);
  };

  for (const storeName of [
    "upload",
    "upload:dir",
    "backup",
    "history",
    "download:other",
  ]) {
    const items = [{ id: "same", status: "running" }];
    expect(filter(storeName, items, flushFn)).toBe(items);
  }
  expect(flushed).toEqual([]);

  const first = { id: "1", status: "running", progress: 1 };
  const firstItems = [first];
  expect(filter("download", firstItems, flushFn)).toEqual([first]);
  expect(firstItems).toEqual([first]);
  expect(flushed).toEqual([]);

  env.clock.advance(100);
  const second = { id: "1", status: "running", progress: 2 };
  expect(filter("download", [second], flushFn)).toEqual([]);
  env.clock.advance(100);
  const third = { id: "1", status: "running", progress: 3 };
  expect(filter("download", [third], flushFn)).toEqual([]);
  expect(flushed).toEqual([]);

  env.clock.advance(100);
  const paused = { id: "1", status: "pause", progress: 3 };
  expect(filter("download", [paused], flushFn)).toEqual([paused]);
  expect(flushed).toEqual([]);

  env.clock.advance(100);
  const pausedProgress = { id: "1", status: "pause", progress: 4 };
  expect(filter("download", [pausedProgress], flushFn)).toEqual([]);
  env.clock.advance(100);
  const pausedLatest = { id: "1", status: "pause", progress: 5 };
  expect(filter("download", [pausedLatest], flushFn)).toEqual([]);
  expect(env.window.__QUARK_FLUSH_IDB__!()).toBe(1);
  expect(flushed).toEqual([[pausedLatest]]);
  expect(env.window.__QUARK_FLUSH_IDB__!()).toBe(0);

  env.clock.advance(100);
  const finished = { id: "1", status: "finish", progress: 5 };
  expect(filter("download", [finished], flushFn)).toEqual([finished]);

  const noIdItems = [{ status: "running" }, null];
  expect(filter("download", noIdItems, flushFn)).toEqual(noIdItems);

  const dirItem = { id: "dir-1", status: "running" };
  expect(filter("download:dir", [dirItem], flushFn)).toEqual([dirItem]);
  env.clock.advance(100);
  const dirProgress = { id: "dir-1", status: "running", progress: 2 };
  expect(filter("download:dir", [dirProgress], flushFn)).toEqual([]);
  expect(env.window.__QUARK_FLUSH_IDB__!()).toBe(1);
  expect(flushed).toEqual([[pausedLatest], [dirProgress]]);

  // Batch multiple pending items sharing the same flushFn into one call, and
  // verify removeTasks drops pending items and clears throttle state.
  env.clock.advance(100);
  const batchA1 = { id: "b1", status: "running", progress: 1 };
  const batchB1 = { id: "b2", status: "running", progress: 1 };
  expect(filter("download", [batchA1, batchB1], flushFn)).toEqual([
    batchA1,
    batchB1,
  ]);
  env.clock.advance(100);
  const batchA2 = { id: "b1", status: "running", progress: 2 };
  const batchB2 = { id: "b2", status: "running", progress: 2 };
  expect(filter("download", [batchA2, batchB2], flushFn)).toEqual([]);
  expect(env.window.__QUARK_FLUSH_IDB__!()).toBe(2);
  expect(flushed[flushed.length - 1]).toEqual([batchA2, batchB2]);

  env.clock.advance(100);
  const batchA3 = { id: "b1", status: "running", progress: 3 };
  expect(filter("download", [batchA3], flushFn)).toEqual([]);
  env.window.__QUARK_REMOVE_TASKS__!("download", [{ id: "b1" }]);
  expect(env.window.__QUARK_FLUSH_IDB__!()).toBe(0);
  expect(flushed).toHaveLength(3);
  const readded = { id: "b1", status: "running", progress: 0 };
  expect(filter("download", [readded], flushFn)).toEqual([readded]);
});

test("renderer shim IndexedDB filter flushes pending items on timers and page lifecycle events", () => {
  const patched = patchQuarkRendererHtml(SAMPLE_QUARK_RENDERER_HTML);

  const timerEnv = runRendererShim(patched.code, {
    env: { QUARK_IDB_THROTTLE_MS: "1000" },
  });
  const timerFilter = timerEnv.window.__QUARK_FILTER_PUT_TASKS__;
  if (!timerFilter) throw new Error("missing IndexedDB filter hook");
  const timerFlushed: unknown[][] = [];
  const timerFlushFn = (items: unknown[]) => {
    timerFlushed.push(items);
  };
  const first = { id: "t", status: "running", n: 1 };
  expect(timerFilter("download", [first], timerFlushFn)).toEqual([first]);
  timerEnv.clock.advance(100);
  const latest = { id: "t", status: "running", n: 2 };
  expect(timerFilter("download", [latest], timerFlushFn)).toEqual([]);
  timerEnv.clock.advance(999);
  expect(timerFlushed).toEqual([]);
  timerEnv.clock.advance(1);
  expect(timerFlushed).toEqual([[latest]]);
  expect(timerEnv.window.__QUARK_FLUSH_IDB__!()).toBe(0);

  const eventEnv = runRendererShim(patched.code, {
    env: { QUARK_IDB_THROTTLE_MS: "10000" },
  });
  const eventFilter = eventEnv.window.__QUARK_FILTER_PUT_TASKS__;
  if (!eventFilter) throw new Error("missing IndexedDB filter hook");
  const eventFlushed: unknown[][] = [];
  const eventFlushFn = (items: unknown[]) => {
    eventFlushed.push(items);
  };
  expect(
    eventFilter("download", [{ id: "a", status: "running", n: 1 }], eventFlushFn),
  ).toHaveLength(1);
  eventEnv.clock.advance(1000);
  const pendingA = { id: "a", status: "running", n: 2 };
  expect(eventFilter("download", [pendingA], eventFlushFn)).toEqual([]);
  eventEnv.window.emit("beforeunload");
  expect(eventFlushed).toEqual([[pendingA]]);
  eventEnv.clock.advance(1000);
  const pendingA2 = { id: "a", status: "running", n: 3 };
  expect(eventFilter("download", [pendingA2], eventFlushFn)).toEqual([]);
  eventEnv.window.emit("pagehide");
  expect(eventFlushed).toEqual([[pendingA], [pendingA2]]);

  const zeroEnv = runRendererShim(patched.code, {
    env: { QUARK_IDB_THROTTLE_MS: "0" },
  });
  const zeroFilter = zeroEnv.window.__QUARK_FILTER_PUT_TASKS__;
  if (!zeroFilter) throw new Error("missing IndexedDB filter hook");
  const zeroItems = [{ id: "z", status: "running" }];
  expect(zeroFilter("download", zeroItems, () => {})).toBe(zeroItems);

  const keepEnv = runRendererShim(patched.code, {
    env: { QUARK_KEEP_IDB_THROTTLE: "1" },
  });
  expect(keepEnv.window.__QUARK_FILTER_PUT_TASKS__).toBeUndefined();
  expect(keepEnv.window.__QUARK_FLUSH_IDB__).toBeUndefined();
});

test("patchQuarkRendererJs captures the outer store name and skips empty writes", async () => {
  const g = globalThis as Record<string, unknown>;
  const originalHook = g.__QUARK_FILTER_PUT_TASKS__;
  const originalRemoveHook = g.__QUARK_REMOVE_TASKS__;
  const fakeTx = installFakeTransactionOpener();
  try {
    const fixture = buildRendererJsFixture();
    const patched = patchQuarkRendererJs(fixture);
    expect(patched.changed).toBe(true);
    expect(() => new Function(patched.code)).not.toThrow();
    expect(patched.code).toContain("const __quarkStoreName=e;");
    expect(patched.code).toContain("__QUARK_REMOVE_TASKS__");

    const makeDboModule = new Function(
      `${patched.code};return makeDboModule;`,
    )() as () => {
      default: (
        storeName: string,
        suffix: string,
      ) => {
        putTasks: (items: unknown[]) => Promise<void>;
        removeTasks: (items: Array<{ id: string }>) => Promise<void>;
      };
    };

    delete g.__QUARK_FILTER_PUT_TASKS__;
    delete g.__QUARK_REMOVE_TASKS__;
    const downloadDbo = makeDboModule().default("download", "x");
    const originalItems = [{ id: "1", status: "running" }];
    await downloadDbo.putTasks(originalItems);
    expect(fakeTx.calls).toHaveLength(1);
    expect(fakeTx.calls[0]).toEqual({
      mode: "readwrite",
      puts: originalItems,
      deletes: [],
      commits: 1,
    });

    const hookCalls: Array<{ storeName: string; items: unknown[] }> = [];
    const removeCalls: Array<{ storeName: string; items: unknown[] }> = [];
    const flushFns: Array<(items: unknown[]) => void> = [];
    g.__QUARK_FILTER_PUT_TASKS__ = (
      storeName: string,
      items: unknown[],
      flushFn: (items: unknown[]) => void,
    ) => {
      hookCalls.push({ storeName, items });
      flushFns.push(flushFn);
      return [];
    };
    g.__QUARK_REMOVE_TASKS__ = (storeName: string, items: unknown[]) => {
      removeCalls.push({ storeName, items });
    };

    const pendingItems = [{ id: "2", status: "running" }];
    await downloadDbo.putTasks(pendingItems);
    expect(hookCalls).toHaveLength(1);
    expect(hookCalls[0]!.storeName).toBe("download");
    expect(hookCalls[0]!.items).toEqual(pendingItems);
    expect(pendingItems).toEqual([{ id: "2", status: "running" }]);
    expect(fakeTx.calls).toHaveLength(1);

    const flushedItems = [
      { id: "2", status: "running", progress: 99 },
      { id: "3", status: "running", progress: 50 },
    ];
    flushFns[0]!(flushedItems);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fakeTx.calls).toHaveLength(2);
    expect(fakeTx.calls[1]!.puts).toEqual(flushedItems);
    expect(fakeTx.calls[1]!.deletes).toEqual([]);
    expect(fakeTx.calls[1]!.commits).toBe(1);

    await downloadDbo.removeTasks([{ id: "2" }]);
    expect(removeCalls).toEqual([
      { storeName: "download", items: [{ id: "2" }] },
    ]);
    expect(fakeTx.calls).toHaveLength(3);
    expect(fakeTx.calls[2]!.deletes).toEqual(["2"]);
    expect(fakeTx.calls[2]!.commits).toBe(1);

    g.__QUARK_FILTER_PUT_TASKS__ = (storeName: string, items: unknown[]) => {
      hookCalls.push({ storeName, items });
      return items;
    };
    const uploadDbo = makeDboModule().default("upload", "y");
    const uploadItems = [{ id: "u", status: "running" }];
    await uploadDbo.putTasks(uploadItems);
    expect(hookCalls[hookCalls.length - 1]!.storeName).toBe("upload");
    expect(fakeTx.calls).toHaveLength(4);
    expect(fakeTx.calls[3]!.puts).toEqual(uploadItems);

    const second = patchQuarkRendererJs(patched.code);
    expect(second.changed).toBe(false);
    expect(second.code).toBe(patched.code);

    const unknownSource = "function untouched(){return 1;}";
    expect(patchQuarkRendererJs(unknownSource)).toEqual({
      code: unknownSource,
      changed: false,
    });
    const changedPutTasks =
      "t.default=function(e,t){const n=e+t;return{putTasks:async function(e){return e}}};";
    expect(patchQuarkRendererJs(changedPutTasks)).toEqual({
      code: changedPutTasks,
      changed: false,
    });
    const missingFactory =
      'const x={putTasks:async function(e){Date.now();const{tr:t,os:n}=await r("readwrite");e.forEach((e=>{try{n.put(e)}catch(e){console.log("error",e)}})),t.commit()}};';
    expect(patchQuarkRendererJs(missingFactory)).toEqual({
      code: missingFactory,
      changed: false,
    });
  } finally {
    if (originalHook === undefined) delete g.__QUARK_FILTER_PUT_TASKS__;
    else g.__QUARK_FILTER_PUT_TASKS__ = originalHook;
    if (originalRemoveHook === undefined) delete g.__QUARK_REMOVE_TASKS__;
    else g.__QUARK_REMOVE_TASKS__ = originalRemoveHook;
    fakeTx.restore();
  }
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
    const rendererHtml = Buffer.from(SAMPLE_QUARK_RENDERER_HTML, "utf8");
    const rendererJs = Buffer.from(buildRendererJsFixture(), "utf8");
    const asarPath = join(appDir, "app.asar");

    buildTestAsar(asarPath, [
      { path: "dist/main/main.js", content: mainJs, withIntegrity: true },
      {
        path: "dist/renderer/index.html",
        content: rendererHtml,
        withIntegrity: true,
      },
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
    expect(result.rendererHtmlPatched).toBe(true);
    expect(result.rendererJsPatched).toBe(true);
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
      const rendererHtmlNode = rendererDir.files["index.html"] as {
        size: number;
        offset: string;
        integrity?: { hash: string };
      };
      const rendererHtmlOut = Buffer.alloc(rendererHtmlNode.size);
      readSync(
        fd,
        rendererHtmlOut,
        0,
        rendererHtmlNode.size,
        dataOffset + Number(rendererHtmlNode.offset),
      );
      const rendererHtmlText = rendererHtmlOut.toString("utf8");
      expect(rendererHtmlText).toContain(
        '<script id="quark-headless-render-patch">',
      );
      expect(rendererHtmlText).toContain(
        "<script defer=defer src=./index.js></script>",
      );
      expect(rendererHtmlNode.integrity?.hash).toBe(
        computeAsarIntegrity(rendererHtmlOut).hash,
      );
      expect(rendererHtmlNode.integrity?.hash).not.toBe(
        computeAsarIntegrity(rendererHtml).hash,
      );

      const rendererNode = rendererDir.files["index.js"] as {
        size: number;
        offset: string;
        integrity?: { hash: string };
      };
      const rendererOut = Buffer.alloc(rendererNode.size);
      readSync(
        fd,
        rendererOut,
        0,
        rendererNode.size,
        dataOffset + Number(rendererNode.offset),
      );
      const rendererOutText = rendererOut.toString("utf8");
      expect(rendererOutText).toContain("__quarkStoreName");
      expect(rendererOutText).toContain("__QUARK_FILTER_PUT_TASKS__");
      expect(rendererNode.integrity?.hash).toBe(
        computeAsarIntegrity(rendererOut).hash,
      );
      expect(rendererNode.integrity?.hash).not.toBe(
        computeAsarIntegrity(rendererJs).hash,
      );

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
