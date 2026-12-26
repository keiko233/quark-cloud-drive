import assert, { deepStrictEqual as assertEquals } from "node:assert/strict";
import { test } from "bun:test";
import {
  type CdpBrowser,
  clearDownloadTargetCache,
  cookieStore,
  kvStore,
  QUARK_HOME_PAGE_URL,
  setBrowser,
} from "@quark/drive";
import { handleMcpRequest } from "./mcp.ts";
import { app } from "./index.ts";

async function mcp(method: string, params?: object) {
  const response = await handleMcpRequest(new Request("http://quark.local:3000/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));
  assertEquals(response.status, 200);
  assertEquals(response.headers.get("mcp-session-id"), null);
  const reply = await response.json();
  assert(!reply.error, JSON.stringify(reply.error));
  return reply.result;
}

function tool(name: string, args: object) {
  return mcp("tools/call", { name, arguments: args });
}

async function http(path: string, body?: object) {
  const response = await app.handle(new Request(`http://localhost:3000${path}`, body ? {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  } : undefined));
  assertEquals(response.status, 200);
  return response.json();
}

test("MCP exposes only drive tools with flat arguments; the URL-only v1 REST route is gone", async () => {
  const init = await mcp("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  assert(init.capabilities.tools);
  const { tools } = await mcp("tools/list");
  const names = tools.map((item: { name: string }) => item.name).sort();
  assertEquals(names, [
    "control_cloud_tasks",
    "control_downloads",
    "create_download_link",
    "create_folder",
    "delete_files",
    "get_account",
    "get_file",
    "get_share_import",
    "list_cloud_tasks",
    "list_downloads",
    "list_files",
    "login_qr_code",
    "login_status",
    "move_files",
    "rename_file",
    "save_share",
    "set_login_cookie",
    "start_download",
  ]);
  const download = tools.find((item: { name: string }) => item.name === "start_download");
  assertEquals(Object.keys(download.inputSchema.properties).sort(), ["fid", "targetDir"]);
  assertEquals(download.inputSchema.required, ["fid"]);

  const linkTool = tools.find((item: { name: string }) => item.name === "create_download_link");
  assertEquals(
    Object.keys(linkTool.inputSchema.properties).sort(),
    ["fid", "inline", "ttlSeconds"],
  );
  assertEquals(linkTool.inputSchema.required, ["fid"]);

  const old = await app.handle(new Request("http://localhost/download-file?fid=1"));
  assertEquals(old.status, 404);

  const health = await app.handle(new Request("http://localhost/healthz"));
  assertEquals(health.status, 200);
  assertEquals(await health.json(), { ok: true });

  const specRes = await app.handle(new Request("http://localhost/spec.json"));
  assertEquals(specRes.status, 200);
  const spec = await specRes.json() as { info?: { title?: string }; paths?: Record<string, unknown> };
  assertEquals(spec.info?.title, "Quark Cloud Drive API");
  assert(spec.paths?.["/files"], "OpenAPI spec missing /files");
  assert(spec.paths?.["/files/rename"], "OpenAPI spec missing /files/rename");
  assert(spec.paths?.["/files/move"], "OpenAPI spec missing /files/move");
  assert(spec.paths?.["/files/mkdir"], "OpenAPI spec missing /files/mkdir");
  assert(spec.paths?.["/files/delete"], "OpenAPI spec missing /files/delete");
  assert(spec.paths?.["/downloads/links"], "OpenAPI spec missing /downloads/links");
  assert(spec.paths?.["/manager/status"], "OpenAPI spec missing /manager/status");
  const invalid = await tool("start_download", { query: { fid: "wrong-shape" } });
  assertEquals(invalid.isError, true);
});

test("MCP and REST share native downloads, targetDir routing, streaming links, and share verification", async () => {
  await kvStore.open();
  clearDownloadTargetCache();
  const downloads: Array<Record<string, unknown>> = [];
  let saveCount = 0;
  let returnTaskId = true;
  const nativeWindow = {
    navigator: {
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) quark-cloud-drive/3.2.6 Electron/18.3.5",
    },
    require: (module: string) => {
      if (module === "os") return { homedir: () => "C:/users/wineuser" };
      if (module === "path") return { join: (...parts: string[]) => parts.join("/") };
      throw new Error(`unexpected native module ${module}`);
    },
    store: {
      dispatch: { downloadTask: {
        create: async (input: { savePath: string; infos: [{ fid: string }] }) => {
          downloads.push({
            id: 900 + downloads.length + 1,
            fid: input.infos[0].fid,
            name: "example.txt",
            path: `${input.savePath}\\example.txt`,
            status: 3,
          });
        },
      } },
      getState: () => ({ downloadTask: { transportTasks: downloads, completeTasks: [] } }),
    },
  };
  const page = {
    url: () => QUARK_HOME_PAGE_URL,
    waitForLoadState: async () => {},
    getCookies: async () => [
      {
        name: "__pus",
        value: "pus-val",
        domain: ".quark.cn",
        path: "/",
        expires: 2_500_000_000,
        httpOnly: true,
      },
      {
        name: "__puus",
        value: "puus-val",
        domain: ".quark.cn",
        path: "/",
        expires: 2_500_000_000,
        httpOnly: true,
      },
    ],
    evaluate: async (fn: Function, argument?: { url?: string; body?: Record<string, unknown> }) => {
      if (!argument?.url) {
        const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
        const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
        Object.defineProperty(globalThis, "window", { configurable: true, value: nativeWindow });
        Object.defineProperty(globalThis, "navigator", {
          configurable: true,
          value: nativeWindow.navigator,
        });
        try {
          return await fn(argument);
        } finally {
          if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
          else Reflect.deleteProperty(globalThis, "window");
          if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
          else Reflect.deleteProperty(globalThis, "navigator");
        }
      }
      const url = new URL(argument.url);
      let data: object;
      switch (url.pathname) {
        case "/1/clouddrive/file/info":
          data = { fid: "file-1", file_name: "example.txt", size: 64, pdir_fid: "0", file_type: 1, dir: false };
          break;
        case "/1/clouddrive/file/rename":
          data = { fid: argument.body?.fid, file_name: argument.body?.file_name };
          break;
        case "/1/clouddrive/file/move":
          assertEquals(argument.body?.action_type, 1);
          assertEquals(argument.body?.exclude_fids, []);
          data = { task_id: "move-1", finish: false };
          break;
        case "/1/clouddrive/file":
          assertEquals(argument.body?.dir_path, "");
          assertEquals(argument.body?.dir_init_lock, false);
          data = {
            fid: "folder-new",
            file_name: argument.body?.file_name,
            pdir_fid: argument.body?.pdir_fid,
          };
          break;
        case "/1/clouddrive/file/delete":
          assertEquals(argument.body?.action_type, 2);
          assertEquals(argument.body?.exclude_fids, []);
          data = { task_id: "", finish: true };
          break;
        case "/1/clouddrive/file/download":
          data = [{
            fid: "file-1",
            file_name: "example.txt",
            size: 64,
            md5: "md5-example",
            download_url: "https://dl-pc-zb.drive.quark.cn/example.txt?auth_key=1",
          }];
          break;
        case "/1/clouddrive/auth/pc/flush":
          data = {};
          break;
        case "/1/clouddrive/share/sharepage/token":
          assertEquals(argument.body?.passcode, "1234");
          data = { stoken: "private-stoken" };
          break;
        case "/1/clouddrive/share/sharepage/detail":
          data = { list: [{ fid: "source", file_name: "example.txt", share_fid_token: "source-token" }] };
          break;
        case "/1/clouddrive/share/sharepage/save":
          saveCount++;
          assertEquals(argument.body?.pdir_fid, "0");
          assertEquals(argument.body?.to_pdir_fid, "target");
          data = returnTaskId ? { task_id: "share-1" } : {};
          break;
        case "/1/clouddrive/task":
          assertEquals(url.searchParams.get("task_id"), "share-1");
          data = url.searchParams.get("retry_index") === "0"
            ? { status: 1 }
            : { status: 2, save_as: { save_as_top_fids: ["saved"] } };
          break;
        default:
          throw new Error(`unexpected Quark API request: ${url.pathname}`);
      }
      return { status: 200, text: JSON.stringify({ code: 0, data }) };
    },
  };
  setBrowser({
    isConnected: () => true,
    contexts: () => [{ pages: () => [page] }],
  } as unknown as CdpBrowser);

  try {
    const download = await tool("start_download", { fid: "file-1", targetDir: "movies/2026" });
    assert(!download.isError, JSON.stringify(download.content));
    assertEquals(download.structuredContent.taskId, "901");
    assertEquals(
      download.structuredContent.directory,
      "C:\\users\\wineuser\\Downloads\\movies\\2026",
    );
    assertEquals(downloads.length, 1);

    const traversal = await tool("start_download", { fid: "file-1", targetDir: "../etc" });
    assertEquals(traversal.isError, true);
    assertEquals(traversal.structuredContent.code, "BAD_REQUEST");

    const link = await tool("create_download_link", { fid: "file-1", ttlSeconds: 300 });
    assert(!link.isError, JSON.stringify(link.content));
    assert.match(
      String(link.structuredContent.url),
      /^http:\/\/quark\.local:3000\/dl\/[^/]+\/example\.txt$/,
    );

    const restLink = await http("/downloads/links", { fid: "file-1", inline: true });
    assertEquals(restLink.disposition, "inline");
    assert.match(String(restLink.url), /^http:\/\/localhost:3000\/dl\/[^/]+\/example\.txt$/);

    const queue = await http("/downloads?taskId=901");
    assertEquals(queue.tasks.map((item: { taskId: string }) => item.taskId), ["901"]);
    assertEquals(queue.tasks[0].status, "running");

    const renamed = await tool("rename_file", { fid: "file-1", name: "renamed.txt" });
    assert(!renamed.isError, JSON.stringify(renamed.content));
    assertEquals(renamed.structuredContent, { fid: "file-1", name: "renamed.txt" });

    const badRename = await tool("rename_file", { fid: "file-1", name: "a/b.txt" });
    assertEquals(badRename.isError, true);
    assertEquals(badRename.structuredContent.code, "BAD_REQUEST");

    const moved = await http("/files/move", { fids: ["file-1"], toFid: "folder-new" });
    assertEquals(moved, {
      taskId: "move-1",
      fids: ["file-1"],
      toFid: "folder-new",
      finished: false,
    });

    const created = await http("/files/mkdir", { name: "Archive" });
    assertEquals(created, { fid: "folder-new", name: "Archive", parentFid: "0" });

    const badMkdir = await app.handle(new Request("http://localhost:3000/files/mkdir", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "bad\\name" }),
    }));
    assertEquals(badMkdir.status, 400);

    const deleted = await tool("delete_files", { fids: ["file-1"] });
    assert(!deleted.isError, JSON.stringify(deleted.content));
    assertEquals(deleted.structuredContent, {
      taskId: null,
      fids: ["file-1"],
      finished: true,
    });

    const save = await tool("save_share", {
      url: "https://pan.quark.cn/s/example?pwd=1234",
      toFid: "target",
    });
    assert(!save.isError, JSON.stringify(save.content));
    assertEquals(save.structuredContent, {
      taskId: "share-1", toDirFid: "target", status: "submitted",
    });
    const pending = await http("/share-imports?taskId=share-1");
    assertEquals(pending.status, "pending");
    const done = await tool("get_share_import", {
      taskId: "share-1", retryIndex: pending.nextRetryIndex,
    });
    assertEquals(done.structuredContent.status, "completed");
    assertEquals(done.structuredContent.savedFids, ["saved"]);
    assertEquals(saveCount, 1);

    returnTaskId = false;
    const rejected = await tool("save_share", {
      url: "https://pan.quark.cn/s/example", passcode: "1234", toFid: "target",
    });
    assertEquals(rejected.isError, true);
    assertEquals(rejected.structuredContent.code, "BAD_GATEWAY");
    assert.match(rejected.structuredContent.message, /submission could not be confirmed/);
  } finally {
    setBrowser(null);
    clearDownloadTargetCache();
  }
});

test("POST /login/cookie verifies saved cookies directly without waking Wine", async () => {
  await kvStore.open();
  setBrowser(null);
  const originalFetch = globalThis.fetch;
  let seenCookie = "";
  let seenUrl = "";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seenUrl = String(input);
    const headers = new Headers(init?.headers);
    seenCookie = headers.get("cookie") ?? "";
    return new Response(
      JSON.stringify({ code: 0, data: { use_capacity: 1, total_capacity: 10 } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const res = await http("/login/cookie", {
      cookie: "__pus=pus-123; __puus=puus-456",
    });
    assertEquals(res, { savedCookies: 2, loggedIn: true });
    assert.match(seenUrl, /\/1\/clouddrive\/member\?/);
    assertEquals(seenCookie, "__pus=pus-123; __puus=puus-456");
  } finally {
    globalThis.fetch = originalFetch;
    await cookieStore.clear();
  }
});
