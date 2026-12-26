import {
  deepStrictEqual as assertEquals,
  rejects as assertRejects,
} from "node:assert/strict";
import { test } from "bun:test";
import type { QuarkRequest, QuarkTransport } from "./http.ts";
import { QuarkApiError } from "./http.ts";
import { QuarkInputError } from "../download-targets.ts";
import {
  buildQuarkFileCreateUrl,
  buildQuarkFileDeleteUrl,
  buildQuarkFileMoveUrl,
  buildQuarkFileRenameUrl,
  createQuarkFolder,
  deleteQuarkFiles,
  moveQuarkFiles,
  renameQuarkFile,
} from "./file-ops-api.ts";

function captureTransport(
  handler: (req: QuarkRequest) => { status?: number; payload: unknown },
): { transport: QuarkTransport; requests: QuarkRequest[] } {
  const requests: QuarkRequest[] = [];
  const transport: QuarkTransport = async (req) => {
    requests.push(req);
    const { status = 200, payload } = handler(req);
    return { status, text: JSON.stringify(payload) };
  };
  return { transport, requests };
}

test("file-ops URLs include required pr/fr query params", () => {
  const cases = [
    [buildQuarkFileRenameUrl(), "/1/clouddrive/file/rename"],
    [buildQuarkFileMoveUrl(), "/1/clouddrive/file/move"],
    [buildQuarkFileCreateUrl(), "/1/clouddrive/file"],
    [buildQuarkFileDeleteUrl(), "/1/clouddrive/file/delete"],
  ] as const;

  for (const [rawUrl, expectedPath] of cases) {
    const url = new URL(rawUrl);
    assertEquals(url.pathname, expectedPath);
    assertEquals(url.searchParams.get("pr"), "ucpro");
    assertEquals(url.searchParams.get("fr"), "pc");
  }
});

test("renameQuarkFile posts expected payload and normalizes response", async () => {
  const { transport, requests } = captureTransport(() => ({
    payload: { code: 0, message: "ok", data: { fid: "f1", file_name: "renamed.mp4" } },
  }));

  const res = await renameQuarkFile(transport, {
    fid: " f1 ",
    name: " renamed.mp4 ",
  });
  assertEquals(res, {
    fid: "f1",
    name: "renamed.mp4",
    raw: { fid: "f1", file_name: "renamed.mp4" },
  });
  assertEquals(requests.length, 1);
  assertEquals(requests[0].method, "POST");
  assertEquals(new URL(requests[0].url).pathname, "/1/clouddrive/file/rename");
  assertEquals(requests[0].body, { fid: "f1", file_name: "renamed.mp4" });
});

test("renameQuarkFile falls back to input fid/name when upstream data is empty", async () => {
  const { transport } = captureTransport(() => ({
    payload: { code: 0, data: {} },
  }));
  const res = await renameQuarkFile(transport, { fid: "f1", name: "new.txt" });
  assertEquals(res, { fid: "f1", name: "new.txt", raw: {} });
});

test("renameQuarkFile rejects invalid inputs with QuarkInputError", async () => {
  const { transport, requests } = captureTransport(() => ({
    payload: { code: 0, data: {} },
  }));
  for (const bad of [
    { fid: "", name: "ok.txt" },
    { fid: "   ", name: "ok.txt" },
    { fid: "f1", name: "" },
    { fid: "f1", name: "   " },
    { fid: "f1", name: "a/b.txt" },
    { fid: "f1", name: "a\\b.txt" },
    { fid: "f1", name: "." },
    { fid: "f1", name: ".." },
  ]) {
    await assertRejects(() => renameQuarkFile(transport, bad), QuarkInputError);
  }
  assertEquals(requests.length, 0);
});

test("moveQuarkFiles handles async and sync upstream responses and deduplicates fids", async () => {
  const asyncCase = captureTransport(() => ({
    payload: { code: 0, data: { task_id: "move-task-1", finish: false } },
  }));
  const asyncRes = await moveQuarkFiles(asyncCase.transport, {
    fids: ["f1", " f2 ", "f1"],
    toFid: "dest-1",
  });
  assertEquals(asyncRes, {
    taskId: "move-task-1",
    fids: ["f1", "f2"],
    toFid: "dest-1",
    finished: false,
    raw: { task_id: "move-task-1", finish: false },
  });
  assertEquals(asyncCase.requests[0].method, "POST");
  assertEquals(new URL(asyncCase.requests[0].url).pathname, "/1/clouddrive/file/move");
  assertEquals(asyncCase.requests[0].body, {
    action_type: 1,
    to_pdir_fid: "dest-1",
    filelist: ["f1", "f2"],
    exclude_fids: [],
  });

  const syncCase = captureTransport(() => ({
    payload: { code: 0, data: { task_id: "", finish: true } },
  }));
  const syncRes = await moveQuarkFiles(syncCase.transport, {
    fids: ["f1"],
    toFid: "0",
  });
  assertEquals(syncRes.taskId, null);
  assertEquals(syncRes.finished, true);

  const emptyDataCase = captureTransport(() => ({
    payload: { code: 0, data: {} },
  }));
  const emptyRes = await moveQuarkFiles(emptyDataCase.transport, {
    fids: ["f1"],
    toFid: "0",
  });
  assertEquals(emptyRes.taskId, null);
  assertEquals(emptyRes.finished, true);

  const taskOnlyCase = captureTransport(() => ({
    payload: { code: 0, data: { task_id: "move-task-2" } },
  }));
  const taskOnlyRes = await moveQuarkFiles(taskOnlyCase.transport, {
    fids: ["f1"],
    toFid: "0",
  });
  assertEquals(taskOnlyRes.taskId, "move-task-2");
  assertEquals(taskOnlyRes.finished, false);
});

test("moveQuarkFiles rejects invalid inputs with QuarkInputError", async () => {
  const { transport, requests } = captureTransport(() => ({
    payload: { code: 0, data: {} },
  }));
  for (const bad of [
    { fids: [], toFid: "0" },
    { fids: ["   "], toFid: "0" },
    { fids: ["f1", ""], toFid: "0" },
    { fids: ["f1"], toFid: "" },
    { fids: ["f1"], toFid: "   " },
  ]) {
    await assertRejects(() => moveQuarkFiles(transport, bad), QuarkInputError);
  }
  assertEquals(requests.length, 0);
});

test("createQuarkFolder defaults parentFid to root and validates response", async () => {
  const { transport, requests } = captureTransport(() => ({
    payload: {
      code: 0,
      data: { fid: "dir-new", file_name: "Movies", pdir_fid: "0" },
    },
  }));
  const res = await createQuarkFolder(transport, { name: " Movies " });
  assertEquals(res, {
    fid: "dir-new",
    name: "Movies",
    parentFid: "0",
    raw: { fid: "dir-new", file_name: "Movies", pdir_fid: "0" },
  });
  assertEquals(requests[0].method, "POST");
  assertEquals(new URL(requests[0].url).pathname, "/1/clouddrive/file");
  assertEquals(requests[0].body, {
    pdir_fid: "0",
    file_name: "Movies",
    dir_path: "",
    dir_init_lock: false,
  });

  const missingFid = captureTransport(() => ({
    payload: { code: 0, data: {} },
  }));
  await assertRejects(
    () => createQuarkFolder(missingFid.transport, { name: "Broken" }),
    QuarkApiError,
  );
});

test("createQuarkFolder rejects invalid inputs with QuarkInputError", async () => {
  const { transport, requests } = captureTransport(() => ({
    payload: { code: 0, data: { fid: "x" } },
  }));
  for (const bad of [
    { name: "" },
    { name: "   " },
    { name: "sub/dir" },
    { name: "sub\\dir" },
    { name: "." },
    { name: ".." },
    { parentFid: "", name: "ok" },
    { parentFid: "  ", name: "ok" },
  ]) {
    await assertRejects(() => createQuarkFolder(transport, bad), QuarkInputError);
  }
  assertEquals(requests.length, 0);
});

test("deleteQuarkFiles posts action_type 2 and maps taskId/finished", async () => {
  const { transport, requests } = captureTransport(() => ({
    payload: { code: 0, data: { task_id: "del-1", finish: false } },
  }));
  const res = await deleteQuarkFiles(transport, { fids: ["f1", "f2"] });
  assertEquals(res, {
    taskId: "del-1",
    fids: ["f1", "f2"],
    finished: false,
    raw: { task_id: "del-1", finish: false },
  });
  assertEquals(requests[0].method, "POST");
  assertEquals(new URL(requests[0].url).pathname, "/1/clouddrive/file/delete");
  assertEquals(requests[0].body, {
    action_type: 2,
    filelist: ["f1", "f2"],
    exclude_fids: [],
  });

  const syncCase = captureTransport(() => ({
    payload: { code: 0, data: { finish: true } },
  }));
  const syncRes = await deleteQuarkFiles(syncCase.transport, { fids: ["f1"] });
  assertEquals(syncRes, {
    taskId: null,
    fids: ["f1"],
    finished: true,
    raw: { finish: true },
  });
});

test("deleteQuarkFiles rejects empty fids and surfaces upstream business errors", async () => {
  const { transport, requests } = captureTransport(() => ({
    payload: { code: 41008, message: "file not found" },
  }));
  await assertRejects(() => deleteQuarkFiles(transport, { fids: [] }), QuarkInputError);
  await assertRejects(() => deleteQuarkFiles(transport, { fids: [""] }), QuarkInputError);
  assertEquals(requests.length, 0);

  await assertRejects(
    () => deleteQuarkFiles(transport, { fids: ["missing"] }),
    QuarkApiError,
  );
  assertEquals(requests.length, 1);
});
